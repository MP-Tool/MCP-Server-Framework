/**
 * Credential Guard — locks out guessing, not everyone behind an address.
 *
 * Guessing means presenting many different wrong credentials. A client that keeps sending one
 * stale credential is no guesser, and neither are the other clients that share its address
 * (a NAT, a gateway, an office): counting every rejection per address let one of them lock out
 * all the others. So the guard counts the *different* credentials an address got wrong, and:
 *
 * - a credential that has proven itself is verified whatever its address did,
 * - an address that got too many different credentials wrong is locked for the rest of its window,
 * - a credential that was just rejected is answered from memory, without verifying it again —
 *   which keeps a client retrying a stale key from flooding the service that verifies it.
 *
 * Credentials are only kept as a keyed digest (HMAC-SHA-256 with a key that never leaves the
 * process), and every memory is bounded.
 *
 * @module server/middleware/credential-guard
 */

import crypto from "node:crypto";
import { BoundedMap } from "../../utils/bounded-map.js";

// ============================================================================
// Types
// ============================================================================

/** Options for {@link createCredentialGuard}. */
export interface CredentialGuardOptions {
  /** Different wrong credentials an address may present in one window before it is locked. */
  readonly maxDistinctFailures: number;
  /** Window length in ms, counted from the address's first failure. */
  readonly windowMs: number;
  /** How long a rejected credential is answered from memory. */
  readonly rejectedForMs: number;
  /** How long a credential that was accepted passes a lock. */
  readonly provenForMs: number;
  /**
   * Entries kept in each memory. Past this cap the oldest are dropped, so memory stays bounded
   * however many addresses and credentials show up.
   * @default 10000
   */
  readonly maxEntries?: number | undefined;
}

/** What to do with a credential before verifying it. */
export type CredentialDecision =
  | { readonly kind: "verify" }
  | { readonly kind: "rejected" }
  | { readonly kind: "locked"; readonly retryAfterMs: number };

/** Remembers which credentials and addresses to trust, and which to turn away. */
export interface CredentialGuard {
  /** Decides how to treat a credential an address presents. */
  decide(address: string, credential: string, now?: number): CredentialDecision;
  /**
   * Notes that the credential was rejected.
   *
   * @returns Whether this rejection locked the address
   */
  recordRejected(address: string, credential: string, now?: number): boolean;
  /** Notes that the credential was accepted: it was no guess, and passes locks from now on. */
  recordAccepted(address: string, credential: string, now?: number): void;
}

interface FailureWindow {
  readonly startedAt: number;
  /** Digests of the different credentials the address got wrong in this window. */
  readonly failures: Set<string>;
}

const DEFAULT_MAX_ENTRIES = 10_000;
const VERIFY: CredentialDecision = { kind: "verify" };
const REJECTED: CredentialDecision = { kind: "rejected" };

// ============================================================================
// Factory
// ============================================================================

/**
 * Creates a {@link CredentialGuard}.
 *
 * @param options - Limits, windows and capacity
 * @returns A new guard that knows nothing yet
 */
export function createCredentialGuard(options: CredentialGuardOptions): CredentialGuard {
  const { maxDistinctFailures, windowMs, rejectedForMs, provenForMs } = options;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const digestKey = crypto.randomBytes(32);

  const proven = new BoundedMap<string, number>(maxEntries);
  const rejected = new BoundedMap<string, number>(maxEntries);
  const windows = new BoundedMap<string, FailureWindow>(maxEntries);

  const digest = (credential: string): string =>
    crypto.createHmac("sha256", digestKey).update(credential).digest("base64url");

  /** Whether `key` was noted within `ttlMs`; an older note is dropped. */
  function noted(memory: BoundedMap<string, number>, key: string, ttlMs: number, now: number): boolean {
    const at = memory.get(key);
    if (at === undefined) return false;
    if (now - at < ttlMs) return true;
    memory.delete(key);
    return false;
  }

  /** Notes `key` as the most recent entry, so the cap drops the oldest first. */
  function note(memory: BoundedMap<string, number>, key: string, now: number): void {
    memory.delete(key);
    memory.set(key, now);
  }

  /** The address's open window, or `undefined` when it has none (a passed window is dropped). */
  function openWindow(address: string, now: number): FailureWindow | undefined {
    const window = windows.get(address);
    if (!window) return undefined;
    if (now - window.startedAt < windowMs) return window;
    windows.delete(address);
    return undefined;
  }

  return {
    decide(address, credential, now = Date.now()) {
      const key = digest(credential);
      if (noted(proven, key, provenForMs, now)) return VERIFY;
      const window = openWindow(address, now);
      if (window && window.failures.size >= maxDistinctFailures) {
        return { kind: "locked", retryAfterMs: window.startedAt + windowMs - now };
      }
      return noted(rejected, key, rejectedForMs, now) ? REJECTED : VERIFY;
    },

    recordRejected(address, credential, now = Date.now()) {
      const key = digest(credential);
      proven.delete(key);
      note(rejected, key, now);

      let window = openWindow(address, now);
      if (!window) {
        window = { startedAt: now, failures: new Set() };
        windows.set(address, window);
      }
      if (window.failures.size >= maxDistinctFailures) return false;
      window.failures.add(key);
      return window.failures.size >= maxDistinctFailures;
    },

    recordAccepted(address, credential, now = Date.now()) {
      const key = digest(credential);
      rejected.delete(key);
      note(proven, key, now);
      openWindow(address, now)?.failures.delete(key);
    },
  };
}
