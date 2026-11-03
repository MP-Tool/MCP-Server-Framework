/**
 * SSE Request Handler
 *
 * Manages SSE session lifecycle — connection setup, message routing,
 * and cleanup. Parallel to the StreamableHttpTransport's role for
 * the modern Streamable HTTP transport.
 *
 * This handler encapsulates all session management so the SSE router
 * remains a thin routing layer.
 *
 * @module server/transport/sse/handler
 */

import type { Request, Response } from "express";
import { SseTransport } from "./transport.js";
import { JsonRpcErrorCode, HttpStatus } from "../../../errors/index.js";
import { TransportErrorMessage } from "../../../errors/core/messages.js";
import { logger as baseLogger } from "../../../logger/index.js";
import type { SessionFactory } from "../types.js";
import { TRANSPORT_LOG_COMPONENTS } from "../constants.js";
import { SESSION_CLOSE_REASONS } from "../../session/index.js";
import type { SessionManager } from "../../session/index.js";
import {
  abandonSession,
  closeSession,
  findOwnSession,
  holdSessionOpen,
  refuseWhenFull,
  registerSession,
} from "../session-wiring.js";
import { once } from "../../../utils/once.js";
import { sendJsonRpcError } from "../json-rpc-response.js";
import { truncateId } from "../../../utils/string-helpers.js";

const logger = baseLogger.child({ component: TRANSPORT_LOG_COMPONENTS.SSE });

/** @internal Log messages for SSE request handler */
const LogMessages = {
  // Connection lifecycle
  SESSION_CREATED: "SSE session created: %s",
  SESSION_CONNECTION_ERROR: "MCP session connection error for session %s: %s",
  STREAM_CONNECTED: "SSE stream connected for session: %s",
  CONNECTION_SETUP_ERROR: "Error setting up SSE connection: %s",
  // Message handling
  POST_REJECTED_NO_SESSION_PARAM: "SSE POST %s rejected: missing sessionId query param",
  POST_REJECTED_SESSION_NOT_FOUND: "SSE POST %s rejected: session not found [%s]",
  POST_MESSAGE: "SSE POST %s [%s] method=%s",
  POST_ERROR: "Error handling SSE POST for session %s: %s",
} as const;

// ============================================================================
// SSE Request Handler
// ============================================================================

/**
 * Handles SSE transport session lifecycle and message routing.
 *
 * Manages session creation, connection setup, and message dispatching
 * for the legacy HTTP+SSE transport (deprecated protocol 2024-11-05).
 */
export class SseRequestHandler {
  constructor(
    private readonly sessionFactory: SessionFactory,
    private readonly sessionManager: SessionManager,
  ) {}

  // ==========================================================================
  // Connection Handler
  // ==========================================================================

  /**
   * Handle an SSE connection (shared logic for /mcp and /sse endpoints).
   *
   * Creates an SSE stream and connects the MCP server to it.
   * The messageEndpoint parameter determines where clients should POST messages to.
   *
   * Note: mcpServer.connect() automatically calls transport.start() internally,
   * which sends the 'endpoint' SSE event with the message URL containing the sessionId.
   *
   * NOTE: This function requires real SSE connections for full test coverage.
   */
  /* v8 ignore start - SSE requires real SSE connections for testing */
  async handleConnection(req: Request, res: Response, messageEndpoint: string): Promise<void> {
    // Checked before the SSE stream starts: once its headers are out, a refusal has to close it.
    if (refuseWhenFull(this.sessionManager, "sse", req, res, logger)) return;

    try {
      // Created before the stream starts: afterwards a failure could not be answered anymore.
      const mcpSession = this.sessionFactory();

      // Create our custom SSE transport
      const transport = new SseTransport(messageEndpoint, res);

      // Start the transport first (sends endpoint event with sessionId)
      await transport.start();

      // Get the sessionId that was sent to the client in the endpoint event
      const sessionId = transport.sessionId;

      // IMPORTANT: Create unified session BEFORE connecting MCP session!
      const session = registerSession(
        this.sessionManager,
        req,
        { id: sessionId, transportType: "sse", transport, mcpSession },
        logger,
      );
      if (!session) return;

      logger.debug(LogMessages.SESSION_CREATED, sessionId);
      holdSessionOpen(this.sessionManager, session, res);

      // transport.onclose and req.on('close') fire independently
      const closeOnce = once(() => {
        void closeSession(this.sessionManager, sessionId, SESSION_CLOSE_REASONS.CLIENT_DISCONNECT, logger);
      });

      // Handle cleanup when connection closes
      transport.onclose = closeOnce;

      // Also handle request close/error
      req.on("close", closeOnce);

      // Connect MCP session to transport
      // Note: This is intentionally NOT awaited because connect() may block
      // waiting for the initialize message from the client.
      mcpSession.sdk.connect(transport).catch((err: unknown) => {
        logger.error(LogMessages.SESSION_CONNECTION_ERROR, sessionId, err);
        void abandonSession(this.sessionManager, sessionId, { transport, mcpSession }, logger);
      });

      logger.debug(LogMessages.STREAM_CONNECTED, sessionId);
    } catch (error: unknown) {
      logger.error(LogMessages.CONNECTION_SETUP_ERROR, error);
      sendJsonRpcError(
        res,
        HttpStatus.INTERNAL_SERVER_ERROR,
        JsonRpcErrorCode.INTERNAL_ERROR,
        TransportErrorMessage.INTERNAL_ERROR,
      );
    }
  }
  /* v8 ignore stop */

  // ==========================================================================
  // Message Handler
  // ==========================================================================

  /**
   * Handle an incoming POST message for an SSE session.
   *
   * Looks up the session by query parameter, validates it, and delegates
   * the message to the session's SseTransport.
   */
  /* v8 ignore start - SSE session handling */
  async handleMessage(req: Request, res: Response, endpoint: string): Promise<void> {
    const rawSessionId = req.query.sessionId;
    const sessionId = typeof rawSessionId === "string" ? rawSessionId : undefined;

    if (!sessionId) {
      logger.warn(LogMessages.POST_REJECTED_NO_SESSION_PARAM, endpoint);
      sendJsonRpcError(
        res,
        HttpStatus.BAD_REQUEST,
        JsonRpcErrorCode.SERVER_ERROR,
        TransportErrorMessage.SESSION_ID_QUERY_REQUIRED,
      );
      return;
    }

    const session = findOwnSession(this.sessionManager, sessionId, req, "sse");
    if (!session) {
      logger.warn(LogMessages.POST_REJECTED_SESSION_NOT_FOUND, endpoint, truncateId(sessionId));
      sendJsonRpcError(
        res,
        HttpStatus.NOT_FOUND,
        JsonRpcErrorCode.SESSION_NOT_FOUND,
        TransportErrorMessage.SESSION_NOT_FOUND,
      );
      return;
    }

    // Update session activity timestamp (idle timeout tracking)
    this.sessionManager.touch(sessionId);

    try {
      const method = req.body?.method || "unknown";
      logger.debug(LogMessages.POST_MESSAGE, endpoint, truncateId(sessionId), method);
      // @transport-downcast — Sessions in this handler are exclusively created with SSE transport
      const transport = session.transport.instance as SseTransport;
      await transport.handlePostMessage(req, res, req.body);
    } catch (error: unknown) {
      logger.error(LogMessages.POST_ERROR, sessionId, error);
      sendJsonRpcError(
        res,
        HttpStatus.INTERNAL_SERVER_ERROR,
        JsonRpcErrorCode.INTERNAL_ERROR,
        TransportErrorMessage.INTERNAL_ERROR,
      );
    }
  }
  /* v8 ignore stop */
}
