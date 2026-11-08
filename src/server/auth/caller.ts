/**
 * Who is asking — for the hooks that check a caller's credential against another service.
 *
 * A server that checks credentials on its callers' behalf sits between them and the service
 * that verifies them. Such services commonly slow down failed sign-ins per client address.
 * Told nothing, they see every caller under this server's address, and a few wrong guesses
 * from anyone lock out everyone. So the hooks learn the caller's address ({@link CallerInfo}):
 * to pass it on the way a proxy does (`Forwarded: for=…`, RFC 7239, or `X-Forwarded-For`),
 * for an audit trail, or for limits of their own.
 *
 * When that service refuses further attempts for now, a hook throws
 * {@link TooManyAttemptsError}; the client then gets 429 — with `Retry-After` when the wait is
 * known — rather than a server error.
 *
 * @module server/auth/caller
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { isIPv4 } from "node:net";
import type { NextFunction, Request, Response } from "express";

// ============================================================================
// The Caller
// ============================================================================

/** The client a sign-in hook is asked about. */
export interface CallerInfo {
  /**
   * The client's address as this server determined it: the peer of the connection, or — with
   * `MCP_TRUST_PROXY` — the client a trusted proxy names. A forwarding header a client sets
   * itself never counts; without trusted proxies such requests are refused before any hook
   * runs. IPv4 clients are named in dotted form, also when they reach an IPv6 socket.
   * `undefined` only when the connection is already gone.
   */
  readonly remoteAddress: string | undefined;
}

/** The prefix a dual-stack socket puts before an IPv4 client's address (`::ffff:192.0.2.1`). */
const IPV4_MAPPED_PREFIX = "::ffff:";

/**
 * The caller of a request. Reads `req.ip`, which Express derives from the connection
 * according to the trust-proxy setting the server was started with.
 */
export function callerOf(req: Request): CallerInfo {
  const address = req.ip;
  if (!address) return { remoteAddress: undefined };
  const mapped = address.toLowerCase().startsWith(IPV4_MAPPED_PREFIX)
    ? address.slice(IPV4_MAPPED_PREFIX.length)
    : undefined;
  return { remoteAddress: mapped !== undefined && isIPv4(mapped) ? mapped : address };
}

// ============================================================================
// A Service That Refuses For Now
// ============================================================================

/**
 * Thrown by a sign-in hook when the service that checks the credential refuses further
 * attempts for now — typically its answer 429. The client is answered 429, with `Retry-After`
 * when the wait is known, and nothing counts as a failed sign-in.
 */
export class TooManyAttemptsError extends Error {
  /** Seconds until the service takes attempts again, when it said so. */
  readonly retryAfterSeconds: number | undefined;

  /**
   * @param retryAfterSeconds - When the service says how long to wait; rounded up to whole seconds
   * @param message - For logs; the client is told the wait, not this message
   */
  constructor(
    retryAfterSeconds?: number,
    message = "The service that checks credentials refuses further attempts for now",
  ) {
    super(message);
    this.name = "TooManyAttemptsError";
    this.retryAfterSeconds =
      retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? Math.ceil(retryAfterSeconds)
        : undefined;
  }
}

/** Sets `Retry-After` when the wait is known. */
export function setRetryAfter(res: Response, error: TooManyAttemptsError): void {
  if (error.retryAfterSeconds !== undefined) res.setHeader("Retry-After", String(error.retryAfterSeconds));
}

/** What a person reads when their sign-in was refused for now. */
export function tryAgainText(error: TooManyAttemptsError): string {
  const seconds = error.retryAfterSeconds;
  if (seconds === undefined) return "Too many sign-in attempts. Try again later.";
  return `Too many sign-in attempts. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
}

// ============================================================================
// Token Endpoint
// ============================================================================

/** What the token request being handled carries past the SDK's handler, which passes on no request. */
interface TokenRequestScope {
  readonly caller: CallerInfo;
  retryAfterSeconds?: number | undefined;
}

const tokenRequest = new AsyncLocalStorage<TokenRequestScope>();

/**
 * The caller of the token request being handled. The SDK's token handler passes neither the
 * request nor its address on to the provider, so it travels with the request's asynchronous
 * context ({@link tokenRequestScope}).
 */
export function currentCaller(): CallerInfo {
  return tokenRequest.getStore()?.caller ?? { remoteAddress: undefined };
}

/**
 * Reports, from inside the token request being handled, that a hook was refused for now: the
 * answer becomes 429 with `Retry-After` (see {@link tokenRequestScope}).
 */
export function noteTooManyAttempts(error: TooManyAttemptsError): void {
  const scope = tokenRequest.getStore();
  if (scope) scope.retryAfterSeconds = error.retryAfterSeconds;
}

/**
 * Mount on the token endpoint in front of every handler there. It makes the caller known to
 * whatever the SDK's handler calls, and turns its `too_many_requests` answer — which the SDK
 * sends with 400, like every OAuth error — into 429 with `Retry-After`.
 */
export function tokenRequestScope(req: Request, res: Response, next: NextFunction): void {
  const scope: TokenRequestScope = { caller: callerOf(req) };
  const sendJson = res.json.bind(res);
  res.json = (payload?: unknown): Response => {
    if ((payload as { error?: unknown } | undefined)?.error === "too_many_requests") {
      res.status(429);
      if (scope.retryAfterSeconds !== undefined) res.setHeader("Retry-After", String(scope.retryAfterSeconds));
    }
    return sendJson(payload);
  };
  tokenRequest.run(scope, next);
}
