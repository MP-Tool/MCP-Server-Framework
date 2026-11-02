/**
 * Shared session wiring for HTTP-based transport handlers.
 *
 * The Streamable HTTP stateful handler and the legacy SSE handler both bind a
 * connecting request's verified auth to the session and close the session on
 * client disconnect. Both bindings were historically duplicated per handler —
 * and the auth binding was independently missed (and fixed) in each one. This
 * module is the single place for that wiring so a future transport cannot
 * forget it.
 *
 * @module server/transport/session-wiring
 */

import type { Request } from "express";
import { createAuthContext } from "../auth/index.js";
import type { AuthContext } from "../auth/index.js";
import { SESSION_CLOSE_REASONS } from "../session/index.js";
import type { SessionManager } from "../session/index.js";
import type { Logger } from "../../logger/index.js";
import { errorMessage } from "../../utils/error-helpers.js";

/**
 * Build the session's `AuthContext` from the connecting request's verified
 * auth. Prefers the middleware-provided context (`req.mcp_authenticated_context`)
 * and falls back to constructing one from the SDK's `req.auth`. Returns
 * `undefined` for anonymous requests.
 */
export function buildSessionAuth(req: Request): AuthContext | undefined {
  return (
    req.mcp_authenticated_context ??
    (req.auth ? createAuthContext(req.auth, req.auth.clientId, req.auth.scopes, req.auth.extra) : undefined)
  );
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
  const requestPrincipal = req.mcp_authenticated_context?.userId ?? req.auth?.clientId;
  return sessionAuth.userId === requestPrincipal;
}

/**
 * Close a session after a client disconnect — fire-and-forget with a warn-only
 * catch, so a failing close can never propagate into transport callbacks.
 */
export function closeSessionOnDisconnect(sessionManager: SessionManager, sessionId: string, logger: Logger): void {
  void sessionManager.close(sessionId, SESSION_CLOSE_REASONS.CLIENT_DISCONNECT).catch((err: unknown) => {
    logger.warn("Error closing session on client disconnect: %s", errorMessage(err));
  });
}
