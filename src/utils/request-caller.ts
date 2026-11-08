/**
 * The caller of the request being handled, for code that is not handed the request itself.
 *
 * The HTTP layer runs each request in its caller's scope ({@link runAsCaller}); a tool handler
 * learns it as `ToolContext.caller`, and so does whatever a library calls without the request.
 *
 * @module utils/request-caller
 */

import { AsyncLocalStorage } from "node:async_hooks";

/** Who made a request. */
export interface CallerInfo {
  /**
   * The client's address as this server determined it: the peer of the connection, or — with
   * `MCP_TRUST_PROXY` — the client a trusted proxy names. A forwarding header a client sets
   * itself never counts; without trusted proxies such requests are refused before anything
   * runs on their behalf. IPv4 clients are named in dotted form, also when they reach an IPv6
   * socket. `undefined` without a network connection (stdio) or once it is gone.
   */
  readonly remoteAddress: string | undefined;
}

const NOBODY: CallerInfo = Object.freeze({ remoteAddress: undefined });

const scope = new AsyncLocalStorage<CallerInfo>();

/** Runs `fn` — and everything it starts — on behalf of `caller`. */
export function runAsCaller<T>(caller: CallerInfo, fn: () => T): T {
  return scope.run(caller, fn);
}

/** The caller of the request being handled; one without an address outside of a request. */
export function currentCaller(): CallerInfo {
  return scope.getStore() ?? NOBODY;
}
