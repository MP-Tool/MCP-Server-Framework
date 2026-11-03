/**
 * Stateful Streamable HTTP Handler
 *
 * Manages persistent sessions with one SDK transport per client.
 * Session lifecycle is tracked via SessionManager.
 *
 * @module server/transport/streamable-http/stateful-handler
 */

import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { EventStore } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

import { SESSION_CLOSE_REASONS } from "../../session/index.js";
import type { Session, SessionManager } from "../../session/index.js";
import {
  abandonSession,
  closeSession,
  findOwnSession,
  holdSessionOpen,
  refuseWhenFull,
  registerSession,
} from "../session-wiring.js";
import { once } from "../../../utils/once.js";
import type { SessionFactory } from "../types.js";
import { createSessionScopedEventStore } from "./session-scoped-event-store.js";
import { JsonRpcErrorCode, HttpStatus } from "../../../errors/index.js";
import { TransportErrorMessage } from "../../../errors/core/messages.js";
import { logger as baseLogger } from "../../../logger/index.js";
import { TRANSPORT_LOG_COMPONENTS, MCP_HEADERS, SESSION_ID_QUERY_PARAMS } from "../constants.js";
import { startSseKeepalive } from "../sse-keepalive.js";
import type { TransportRequestHandler } from "./transport.js";

import { sendJsonRpcError } from "../json-rpc-response.js";
import { truncateId } from "../../../utils/string-helpers.js";

const logger = baseLogger.child({
  component: TRANSPORT_LOG_COMPONENTS.STREAMABLE_HTTP,
});

/** @internal Log messages for stateful handler */
const LogMessages = {
  POST_NO_SESSION: "POST /mcp rejected: missing session ID for non-initialize request",
  POST_SESSION_NOT_FOUND: "POST /mcp rejected: MCP session not found [%s]",
  POST_MESSAGE: "POST /mcp [%s] method=%s",
  SESSION_CREATING: "Creating new MCP session from %s",
  SESSION_INITIALIZED: "MCP Session initialized: %s",
  GET_SSE_OPENED: "GET /mcp SSE stream opened [%s]",
  GET_SESSION_NOT_FOUND: "GET /mcp rejected: MCP session not found [%s]",
  GET_SESSION_ID_FROM_QUERY:
    "MCP Session ID received via query parameter — prefer Mcp-Session-Id header to avoid URL leakage via Referer/logs",
  SESSION_ID_INJECTED: "Injected MCP session ID into rawHeaders for SSE request",
  GET_ERROR: "Error handling GET for MCP session %s: %s",
  DELETE_ERROR: "Error handling DELETE for MCP session %s: %s",
} as const;

/** The SDK transport of a session this handler found by its transport type. */
function transportOf(session: Session): StreamableHTTPServerTransport {
  // @transport-downcast — findOwnSession() only returned a session of the "http" transport type
  return session.transport.instance as StreamableHTTPServerTransport;
}

/**
 * Stateful request handler — one SDK transport per persistent session.
 *
 * Manages session creation, lookup, and cleanup via SessionManager.
 */
export class StatefulHandler implements TransportRequestHandler {
  /**
   * Tracks in-flight session creations that have passed the capacity check
   * but haven't yet called sessionManager.create() in the onsessioninitialized callback.
   * Prevents race conditions where concurrent InitializeRequests both pass
   * hasCapacity() before either creates a session.
   */
  private pendingCreations = 0;

  constructor(
    private readonly sessionFactory: SessionFactory,
    private readonly sessionManager: SessionManager,
    private readonly enableJsonResponse: boolean,
    private readonly eventStore?: EventStore,
  ) {}

  async handlePost(req: Request, res: Response): Promise<void> {
    const sessionId = this.getSessionId(req);

    // No session + InitializeRequest → create new session
    if (!sessionId && isInitializeRequest(req.body)) {
      await this.createSession(req, res);
      return;
    }

    // No session + non-init request → error
    if (!sessionId) {
      logger.warn(LogMessages.POST_NO_SESSION);
      sendJsonRpcError(
        res,
        HttpStatus.BAD_REQUEST,
        JsonRpcErrorCode.SERVER_ERROR,
        TransportErrorMessage.SESSION_ID_REQUIRED,
      );
      return;
    }

    // Existing session → delegate to SDK transport
    const session = findOwnSession(this.sessionManager, sessionId, req, "http");
    if (!session) {
      logger.warn(LogMessages.POST_SESSION_NOT_FOUND, truncateId(sessionId));
      sendJsonRpcError(
        res,
        HttpStatus.NOT_FOUND,
        JsonRpcErrorCode.SESSION_NOT_FOUND,
        TransportErrorMessage.SESSION_NOT_FOUND,
      );
      return;
    }

    this.sessionManager.touch(sessionId);
    holdSessionOpen(this.sessionManager, session, res);

    const method = req.body?.method || "unknown";
    logger.trace(LogMessages.POST_MESSAGE, truncateId(sessionId), method);

    await transportOf(session).handleRequest(req, res, req.body);
  }

  async handleGet(req: Request, res: Response): Promise<void> {
    const sessionId = this.resolveSessionId(req);

    if (!sessionId) {
      sendJsonRpcError(
        res,
        HttpStatus.BAD_REQUEST,
        JsonRpcErrorCode.SERVER_ERROR,
        TransportErrorMessage.SESSION_ID_OR_PARAM_REQUIRED,
      );
      return;
    }

    const session = findOwnSession(this.sessionManager, sessionId, req, "http");
    if (!session) {
      logger.warn(LogMessages.GET_SESSION_NOT_FOUND, truncateId(sessionId));
      sendJsonRpcError(
        res,
        HttpStatus.NOT_FOUND,
        JsonRpcErrorCode.SESSION_NOT_FOUND,
        TransportErrorMessage.SESSION_NOT_FOUND_REINIT,
      );
      return;
    }

    this.sessionManager.touch(sessionId);
    holdSessionOpen(this.sessionManager, session, res);

    logger.trace(LogMessages.GET_SSE_OPENED, truncateId(sessionId));

    /* v8 ignore start - SDK SSE stream handling */
    try {
      this.injectSessionIdHeader(req, sessionId);

      // Start keepalive BEFORE awaiting — the SDK's handleRequest() resolves only
      // when the SSE stream closes (Hono adapter blocks on ReadableStream completion).
      // First keepalive fires after 30s, long after SDK has set SSE headers (<1ms).
      const stopKeepalive = startSseKeepalive(res);
      try {
        await transportOf(session).handleRequest(req, res);
      } finally {
        stopKeepalive();
      }
    } catch (error) {
      logger.error(LogMessages.GET_ERROR, sessionId, error);
      sendJsonRpcError(
        res,
        HttpStatus.INTERNAL_SERVER_ERROR,
        JsonRpcErrorCode.INTERNAL_ERROR,
        TransportErrorMessage.INTERNAL_ERROR,
      );
    }
    /* v8 ignore stop */
  }

  async handleDelete(req: Request, res: Response): Promise<void> {
    const sessionId = this.getSessionId(req);

    if (!sessionId) {
      sendJsonRpcError(
        res,
        HttpStatus.BAD_REQUEST,
        JsonRpcErrorCode.SERVER_ERROR,
        TransportErrorMessage.SESSION_ID_REQUIRED,
      );
      return;
    }

    const session = findOwnSession(this.sessionManager, sessionId, req, "http");
    if (!session) {
      sendJsonRpcError(
        res,
        HttpStatus.NOT_FOUND,
        JsonRpcErrorCode.SESSION_NOT_FOUND,
        TransportErrorMessage.SESSION_NOT_FOUND,
      );
      return;
    }

    /* v8 ignore start - SDK DELETE handling */
    try {
      await transportOf(session).handleRequest(req, res);
    } catch (error) {
      logger.error(LogMessages.DELETE_ERROR, sessionId, error);
      sendJsonRpcError(
        res,
        HttpStatus.INTERNAL_SERVER_ERROR,
        JsonRpcErrorCode.INTERNAL_ERROR,
        TransportErrorMessage.INTERNAL_ERROR,
      );
    }
    /* v8 ignore stop */
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Session Creation
  // ─────────────────────────────────────────────────────────────────────────

  private async createSession(req: Request, res: Response): Promise<void> {
    // Sessions still being set up count against the limit, so concurrent InitializeRequests cannot
    // all pass and waste an SDK connection each. Also checked before the SDK handshake: a refusal
    // after it would leave the client with a stale session id.
    if (refuseWhenFull(this.sessionManager, "http", req, res, logger, this.pendingCreations)) return;

    this.pendingCreations++;
    const releaseSlot = once(() => {
      this.pendingCreations--;
    });

    logger.debug(LogMessages.SESSION_CREATING, req.ip || "unknown");

    try {
      const mcpSession = this.sessionFactory();

      // One scoped view per transport (= per session): streams stored through this
      // session can never be replayed by another session (see session-scoped-event-store.ts).
      const scopedEventStore =
        this.eventStore !== undefined ? createSessionScopedEventStore(this.eventStore) : undefined;

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: this.enableJsonResponse,
        ...(scopedEventStore !== undefined && { eventStore: scopedEventStore }),
        onsessioninitialized: (sessionId: string) => {
          releaseSlot();
          logger.trace(LogMessages.SESSION_INITIALIZED, truncateId(sessionId));
          registerSession(
            this.sessionManager,
            req,
            { id: sessionId, transportType: "http", transport, mcpSession },
            logger,
          );
        },
      });

      /* v8 ignore start - SDK callback registration */
      transport.onclose = once(() => {
        releaseSlot();
        // Reclaim this session's stored events promptly (data minimization) — the
        // TTL sweep / capacity eviction remain the backstop for abandoned streams.
        scopedEventStore?.evictOwnStreams();
        const sid = transport.sessionId;
        if (sid) {
          void closeSession(this.sessionManager, sid, SESSION_CLOSE_REASONS.CLIENT_DISCONNECT, logger);
        }
      });
      /* v8 ignore stop */

      try {
        await mcpSession.sdk.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (connectError) {
        await abandonSession(this.sessionManager, transport.sessionId, { transport, mcpSession }, logger);
        throw connectError;
      }
    } finally {
      releaseSlot();
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Helpers
  // ─────────────────────────────────────────────────────────────────────────

  private getSessionId(req: Request): string | undefined {
    const value = req.headers[MCP_HEADERS.SESSION_ID];
    return typeof value === "string" ? value : undefined;
  }

  private resolveSessionId(req: Request): string | undefined {
    const headerValue = this.getSessionId(req);
    if (headerValue) return headerValue;

    for (const param of SESSION_ID_QUERY_PARAMS) {
      const value = req.query[param];
      if (typeof value === "string" && value) {
        logger.warn(LogMessages.GET_SESSION_ID_FROM_QUERY);
        return value;
      }
    }

    return undefined;
  }

  private injectSessionIdHeader(req: Request, sessionId: string): void {
    if (!req.headers[MCP_HEADERS.SESSION_ID] && sessionId) {
      req.rawHeaders.push(MCP_HEADERS.SESSION_ID, sessionId);
      // @express-api — IncomingHttpHeaders lacks writable string index; safe mutation for framework-internal header injection
      (req.headers as Record<string, string | string[] | undefined>)[MCP_HEADERS.SESSION_ID] = sessionId;
      logger.trace(LogMessages.SESSION_ID_INJECTED);
    }
  }
}
