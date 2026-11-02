/**
 * Remembers values that may be used only once — the `jti` of a client assertion or of a
 * DPoP proof — for as long as they would be accepted.
 *
 * Unlike {@link BoundedMap} it never makes room by forgetting an entry that is still within
 * its lifetime: a forgotten entry is a replay that goes unnoticed. When it is full of live
 * entries it refuses new ones instead — nothing is accepted that could not be recognised
 * again.
 *
 * @module server/auth/oauth/replay-cache
 */

/** Expired entries are cleared at most this often when the cache is full. */
const SWEEP_INTERVAL_MS = 1_000;

/**
 * What became of a value that was to be used:
 * - `fresh` — it had not been used before, and is remembered now;
 * - `replayed` — it was used before;
 * - `unknown` — there is no room to remember it, so it cannot be accepted either.
 */
export type Claim = "fresh" | "replayed" | "unknown";

export class ReplayCache {
  /** Value → instant (ms) after which it would no longer be accepted anyway. */
  private readonly seen = new Map<string, number>();
  private lastSweep = 0;

  /** @param maxEntries - How many values are remembered at once */
  constructor(private readonly maxEntries: number) {}

  /**
   * Claims a value for its one use.
   *
   * @param key - The value, qualified by whoever it belongs to
   * @param expiresAtMs - When the value stops being acceptable on its own
   * @returns Only `fresh` means the value may be accepted
   */
  claim(key: string, expiresAtMs: number, now: number = Date.now()): Claim {
    const known = this.seen.get(key);
    if (known !== undefined && known > now) return "replayed";

    if (this.seen.size >= this.maxEntries && now - this.lastSweep >= SWEEP_INTERVAL_MS) {
      this.lastSweep = now;
      for (const [value, expiresAt] of this.seen) {
        if (expiresAt <= now) this.seen.delete(value);
      }
    }
    if (this.seen.size >= this.maxEntries && !this.seen.has(key)) return "unknown";

    this.seen.set(key, expiresAtMs);
    return "fresh";
  }

  get size(): number {
    return this.seen.size;
  }
}
