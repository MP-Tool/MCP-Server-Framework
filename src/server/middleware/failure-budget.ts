/**
 * Failure Budget — a per-client allowance of failed attempts.
 *
 * A request rate limiter counts requests; this counts only what the caller reports as a
 * failure. The difference matters for credential checks: a client that authenticates
 * correctly must never be slowed down by its own traffic — however many requests it has in
 * flight and however many long-lived streams it opens and drops — while a client that keeps
 * presenting bad credentials is locked out after a fixed number of them.
 *
 * Each client gets a fixed window that opens with its first failure. Once the window holds
 * `max` failures the client is locked out until the window has passed.
 *
 * @module server/middleware/failure-budget
 */

import { BoundedMap } from "../../utils/bounded-map.js";

// ============================================================================
// Types
// ============================================================================

/** Options for {@link createFailureBudget}. */
export interface FailureBudgetOptions {
  /** Failures a client may accumulate in one window before it is locked out. */
  readonly max: number;
  /** Window length in ms, counted from the client's first failure. */
  readonly windowMs: number;
  /**
   * Maximum number of clients tracked at once. Past this cap the oldest window is dropped,
   * so memory stays bounded however many addresses fail.
   * @default 10000
   */
  readonly maxClients?: number | undefined;
}

/** A per-client budget of failed attempts. */
export interface FailureBudget {
  /** Milliseconds until `client` may try again — `0` while it still has budget. */
  lockedForMs(client: string, now?: number): number;
  /** Charges one failed attempt to `client`. */
  recordFailure(client: string, now?: number): void;
}

interface FailureWindow {
  failures: number;
  readonly startedAt: number;
}

const DEFAULT_MAX_CLIENTS = 10_000;

// ============================================================================
// Factory
// ============================================================================

/**
 * Creates a {@link FailureBudget}.
 *
 * @param options - Budget size, window length and capacity
 * @returns A new, empty failure budget
 */
export function createFailureBudget(options: FailureBudgetOptions): FailureBudget {
  const { max, windowMs } = options;
  const windows = new BoundedMap<string, FailureWindow>(options.maxClients ?? DEFAULT_MAX_CLIENTS);

  /** The client's open window, or `undefined` when it has none (a passed window is dropped). */
  function openWindow(client: string, now: number): FailureWindow | undefined {
    const window = windows.get(client);
    if (!window) return undefined;
    if (now - window.startedAt >= windowMs) {
      windows.delete(client);
      return undefined;
    }
    return window;
  }

  return {
    lockedForMs(client: string, now: number = Date.now()): number {
      const window = openWindow(client, now);
      return window && window.failures >= max ? window.startedAt + windowMs - now : 0;
    },

    recordFailure(client: string, now: number = Date.now()): void {
      const window = openWindow(client, now);
      if (window) {
        window.failures += 1;
        return;
      }
      windows.set(client, { failures: 1, startedAt: now });
    },
  };
}
