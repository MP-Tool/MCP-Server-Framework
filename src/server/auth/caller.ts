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
 * Tools learn their caller as well ({@link callerScope}), for what they ask other services on
 * the caller's behalf.
 *
 * @module server/auth/caller
 */

import { isIPv4 } from "node:net";
import type { NextFunction, Request, Response } from "express";
import { currentCaller, runAsCaller, type CallerInfo } from "../../utils/request-caller.js";

export { currentCaller, type CallerInfo };

// ============================================================================
// The Caller
// ============================================================================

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
// The Request Being Handled
// ============================================================================

/** Seconds to wait, noted for the token request whose caller this is (see {@link noteTooManyAttempts}). */
const retryAfterOf = new WeakMap<CallerInfo, number | undefined>();

/**
 * Mount in front of every route (after the trust-proxy setting): makes the caller of the
 * request known to whatever runs on its behalf — a tool handler (`ToolContext.caller`), or a
 * provider method the SDK calls without the request ({@link currentCaller}).
 */
export function callerScope(req: Request, _res: Response, next: NextFunction): void {
  runAsCaller(callerOf(req), next);
}

/**
 * Reports, from inside the token request being handled, that a hook was refused for now: the
 * answer becomes 429 with `Retry-After` (see {@link answerTooManyRequestsWith429}).
 */
export function noteTooManyAttempts(error: TooManyAttemptsError): void {
  retryAfterOf.set(currentCaller(), error.retryAfterSeconds);
}

/**
 * Mount on the token endpoint: turns the SDK handler's `too_many_requests` answer — sent with
 * 400, like every OAuth error — into 429, with `Retry-After` when the wait is known.
 */
export function answerTooManyRequestsWith429(_req: Request, res: Response, next: NextFunction): void {
  const sendJson = res.json.bind(res);
  res.json = (payload?: unknown): Response => {
    if ((payload as { error?: unknown } | undefined)?.error === "too_many_requests") {
      res.status(429);
      const wait = retryAfterOf.get(currentCaller());
      if (wait !== undefined) res.setHeader("Retry-After", String(wait));
    }
    return sendJson(payload);
  };
  next();
}
