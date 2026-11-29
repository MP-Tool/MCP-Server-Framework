/**
 * Shared session wiring for HTTP-based transport handlers.
 *
 * The Streamable HTTP stateful handler and the legacy SSE handler both refuse
 * sessions over the limits, bind a connecting request's verified auth to the
 * session, check that later requests come from its principal and close it when
 * the client goes away. This module is the single place for that wiring, so a
 * transport cannot forget any of it.
 *
 * @module server/transport/session-wiring
 */

import type { Request, Response } from "express";
import { createAuthContext } from "../auth/index.js";
import type { AuthContext } from "../auth/index.js";
import { HttpStatus, JsonRpcErrorCode } from "../../errors/index.js";
import { TransportErrorMessage } from "../../errors/core/messages.js";
import { SESSION_CLOSE_REASONS } from "../session/index.js";
import type {
  CreateSessionOptions,
  Session,
  SessionCloseReason,
  SessionManager,
  TransportType,
} from "../session/index.js";
import { logSecurityEvent, requestPathForLog } from "../middleware/logging.js";
import type { Logger } from "../../logger/index.js";
import { authIdentityKey } from "../../utils/auth-identity.js";
import { errorMessage } from "../../utils/error-helpers.js";
import { sendJsonRpcError } from "./json-rpc-response.js";
import { truncateId } from "../../utils/string-helpers.js";

const LogMessages = {
  SESSION_LIMIT_REACHED: "Session limit reached, refusing a new %s session",
  SESSION_REFUSED: "Session limit reached, closing session %s",
  SESSION_CLOSE_ERROR: "Error closing session (%s): %s",
  TRANSPORT_CLOSE_ERROR: "Error closing the transport of a refused or failed session: %s",
  FOREIGN_PRINCIPAL: "Session request rejected: authenticated principal does not own the session",
} as const;

/** What a handler has set up for a new session, ready to be registered. */
type NewSession = Pick<CreateSessionOptions, "transportType" | "transport" | "mcpSession"> & {
  readonly id: string;
};

/**
 * Answers a request for a new session when the limits leave no room, before anything is set up
 * for it: with 503 when the server is full, with 429 when the caller has too many sessions itself.
 *
 * @param pending - Sessions still being set up, which count against the global limit
 * @returns Whether the request was refused
 */
export function refuseWhenFull(
  sessionManager: SessionManager,
  transportType: TransportType,
  req: Request,
  res: Response,
  logger: Logger,
  pending = 0,
): boolean {
  if (sessionManager.isClosing) {
    sendJsonRpcError(
      res,
      HttpStatus.SERVICE_UNAVAILABLE,
      JsonRpcErrorCode.SERVER_ERROR,
      TransportErrorMessage.SHUTTING_DOWN,
    );
    return true;
  }

  if (!sessionManager.hasCapacityForPrincipal(authIdentityKey(buildSessionAuth(req)))) {
    sendJsonRpcError(
      res,
      HttpStatus.TOO_MANY_REQUESTS,
      JsonRpcErrorCode.SERVER_ERROR,
      TransportErrorMessage.TOO_MANY_PRINCIPAL_SESSIONS,
    );
    return true;
  }

  const { activeCount, maxSessions } = sessionManager.stats;
  if (activeCount + pending < maxSessions && sessionManager.hasCapacityForTransport(transportType)) {
    return false;
  }
  logger.warn(LogMessages.SESSION_LIMIT_REACHED, transportType);
  sendJsonRpcError(
    res,
    HttpStatus.SERVICE_UNAVAILABLE,
    JsonRpcErrorCode.SERVER_ERROR,
    TransportErrorMessage.TOO_MANY_SESSIONS,
  );
  return true;
}

/**
 * Build the session's `AuthContext` from the connecting request's verified
 * auth. Prefers the middleware-provided context (`req.mcp_authenticated_context`)
 * and falls back to constructing one from the SDK's `req.auth`. Returns
 * `undefined` for anonymous requests.
 */
function buildSessionAuth(req: Request): AuthContext | undefined {
  return (
    req.mcp_authenticated_context ??
    (req.auth ? createAuthContext(req.auth, req.auth.clientId, req.auth.scopes, req.auth.extra) : undefined)
  );
}

/**
 * Registers a session under the connecting request's verified auth.
 *
 * The limits are checked once more here, as other sessions may have been created during the
 * setup. A refused session is taken down, so the caller has nothing left to clean up.
 *
 * @returns The session, or `undefined` when the limits refused it
 */
export function registerSession(
  sessionManager: SessionManager,
  req: Request,
  newSession: NewSession,
  logger: Logger,
): Session | undefined {
  const auth = buildSessionAuth(req);
  const session = sessionManager.create({ ...newSession, ...(auth !== undefined && { auth }) });
  if (!session) {
    logger.warn(LogMessages.SESSION_REFUSED, truncateId(newSession.id));
    void takeDown(newSession, logger);
  }
  return session;
}

/**
 * Whether a request is made by the principal the session belongs to.
 *
 * A session id is not a credential (MCP: sessions must not be used for authentication):
 * knowing one must not let another authenticated caller read that session's stream or
 * drive its requests. The session records its principal when it is created; every later
 * request has to be authenticated as the same one. Anonymous sessions match anonymous
 * requests only.
 *
 * @param sessionAuth - The auth context the session was created with
 * @param req - The incoming request, after the auth middleware has run
 */
export function isSessionPrincipal(sessionAuth: AuthContext, req: Request): boolean {
  const requestPrincipal = authIdentityKey({ userId: req.mcp_authenticated_context?.userId, authInfo: req.auth });
  return authIdentityKey(sessionAuth) === requestPrincipal;
}

/**
 * The session a request names, if it is the caller's and of this transport. A request from anyone
 * else looks the same as one naming an unknown session, so the answer gives away nothing.
 */
export function findOwnSession(
  sessionManager: SessionManager,
  sessionId: string,
  req: Request,
  transportType: TransportType,
): Session | undefined {
  const session = sessionManager.get(sessionId);
  if (session?.transport.type !== transportType) return undefined;
  if (!isSessionPrincipal(session.auth, req)) {
    logSecurityEvent(LogMessages.FOREIGN_PRINCIPAL, {
      method: req.method,
      path: requestPathForLog(req),
      sessionId: truncateId(sessionId),
    });
    return undefined;
  }
  return session;
}

/**
 * Marks a session as in use until a response has ended, so it does not expire under a running call
 * or an open event stream. Its idle time counts from that end.
 */
export function holdSessionOpen(sessionManager: SessionManager, session: Session, res: Response): void {
  session.metadata.openRequests++;
  res.once("close", () => {
    session.metadata.openRequests--;
    sessionManager.touch(session.id);
  });
}

/**
 * Closes a session from a transport callback or an error path. A failing close is logged and
 * never thrown, so it cannot propagate into the callback or replace the caller's own error.
 */
export async function closeSession(
  sessionManager: SessionManager,
  sessionId: string,
  reason: SessionCloseReason,
  logger: Logger,
): Promise<void> {
  try {
    await sessionManager.close(sessionId, reason);
  } catch (err: unknown) {
    logger.warn(LogMessages.SESSION_CLOSE_ERROR, reason, errorMessage(err));
  }
}

/**
 * Takes down a session whose setup failed, registered or not: the manager tears down a session
 * it knows, what it does not know is closed here. Closing either part twice is safe.
 *
 * @param sessionId - The id, if the setup got as far as assigning one
 */
export async function abandonSession(
  sessionManager: SessionManager,
  sessionId: string | undefined,
  parts: Pick<NewSession, "transport" | "mcpSession">,
  logger: Logger,
): Promise<void> {
  if (sessionId !== undefined) {
    await closeSession(sessionManager, sessionId, SESSION_CLOSE_REASONS.ERROR, logger);
  }
  await takeDown(parts, logger);
}

async function takeDown(
  { transport, mcpSession }: Pick<NewSession, "transport" | "mcpSession">,
  logger: Logger,
): Promise<void> {
  try {
    await transport.close();
  } catch (err: unknown) {
    logger.warn(LogMessages.TRANSPORT_CLOSE_ERROR, errorMessage(err));
  }
  await mcpSession.dispose();
}
