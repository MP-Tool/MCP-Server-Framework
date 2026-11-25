/**
 * Sensitive Key Detection
 *
 * Shared utility for detecting sensitive field names across the framework.
 * Used by both the error serializer and the logger scrubber to ensure
 * consistent redaction behavior.
 *
 * Uses a segment-based algorithm with a blocklist to minimize false positives:
 * - "password" → sensitive
 * - "keyboard" → NOT sensitive (blocklisted)
 * - "monkey_password" → sensitive ("password" segment is genuinely sensitive)
 *
 * @module utils/sensitive-keys
 */

// ============================================================================
// Sensitive Key Lists
// ============================================================================

/**
 * Keys that are considered sensitive and should be redacted.
 * Includes common authentication and security-related terms.
 */
export const SENSITIVE_KEYS = [
  "password",
  "passwd",
  "apiKey",
  "api_key",
  "apiSecret",
  "api_secret",
  "token",
  "secret",
  "authorization",
  "auth_token",
  "access_token",
  "refresh_token",
  "id_token",
  "jwt",
  "bearer",
  "private_key",
  "privateKey",
  "secret_key",
  "secretKey",
  "passphrase",
  "key",
  "credential",
  "sessionSecret",
  "session_secret",
  "sessionToken",
  "session_token",
  "oauth_token",
  "oauth_secret",
  "oauth_code",
  "client_secret",
  "clientSecret",
] as const;

/**
 * Words that should NOT trigger sensitive key detection even if they
 * contain sensitive key patterns. Prevents false positives.
 */
export const SENSITIVE_KEY_BLOCKLIST = [
  "tokenizer",
  "tokenize",
  "tokenization",
  "keyboard",
  "keyframe",
  "keynote",
  "monkey",
  "passthrough",
  "passenger",
  "passage",
] as const;

/**
 * Key segments that mark a number as metadata about a secret rather than the secret itself
 * (`token_count`, `max_tokens`, `password_length`). Deliberately short: a number under any other
 * sensitive key is masked, because over-redacting costs less than leaking.
 */
const NUMERIC_METADATA_SEGMENTS: ReadonlySet<string> = new Set([
  "count",
  "max",
  "min",
  "limit",
  "total",
  "length",
  "size",
  "ttl",
  "expires",
  "expiry",
  "used",
  "remaining",
]);

// ============================================================================
// Separator & Blocklist Pattern Cache
// ============================================================================

/** Separator pattern for splitting compound keys into segments */
const SEGMENT_SEPARATORS = /[_\-.\s]+/;

/**
 * Listed keys made of several segments (`oauth_code`), split once. Such a key is sensitive as a
 * whole run of segments even when no single segment is (`oauth` and `code` mean nothing alone),
 * so it is matched as a run, whatever separator the key uses (`github_oauth_code`, `OAUTH-CODE`).
 */
const MULTI_SEGMENT_KEYS: readonly (readonly string[])[] = SENSITIVE_KEYS.map((key) =>
  key.toLowerCase().split(SEGMENT_SEPARATORS),
).filter((parts) => parts.length > 1);

/** Whether `run` appears in `segments` as consecutive segments. */
function containsRun(segments: readonly string[], run: readonly string[]): boolean {
  for (let start = 0; start + run.length <= segments.length; start++) {
    if (run.every((part, offset) => segments[start + offset] === part)) return true;
  }
  return false;
}

/**
 * Pre-compiled blocklist patterns for word-boundary matching.
 * Built from the internal SENSITIVE_KEY_BLOCKLIST, each word regex-escaped — never user input.
 */
const BLOCKLIST_PATTERNS = SENSITIVE_KEY_BLOCKLIST.map(
  (word) =>
    // eslint-disable-next-line security/detect-non-literal-regexp -- see note above; escaped internal constant.
    new RegExp(`(?:^|[_\\-.\\s])${escapeRegex(word.toLowerCase())}(?:$|[_\\-.\\s])`, "i"),
);

/**
 * Escape a string for literal use inside a RegExp alternation.
 *
 * Exported for pattern compilers that embed consumer-provided key names
 * (e.g. the `SecretScrubber`'s `additionalKeys`) — escaping guarantees the
 * fragments stay literal alternations with no regex semantics.
 */
export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Whether a key names numeric metadata, in `snake_case`, `kebab-case` or `camelCase`.
 *
 * @example
 * ```typescript
 * isNumericMetadataKey('token_count')  // true
 * isNumericMetadataKey('maxTokens')    // true
 * isNumericMetadataKey('password')     // false
 * ```
 */
export function isNumericMetadataKey(key: string): boolean {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(SEGMENT_SEPARATORS)
    .some((segment) => NUMERIC_METADATA_SEGMENTS.has(segment));
}

/**
 * Check if a field/key name is sensitive and should be redacted.
 *
 * Algorithm (5 steps):
 * 0. A listed multi-segment key appearing as a run of segments → sensitive
 * 1. Check if the key contains any sensitive pattern (substring match)
 * 2. If the entire key is an exact blocklist word → not sensitive
 * 3. For compound keys (segments): only sensitive if at least one segment
 *    is genuinely sensitive (not fully explained by blocklist)
 * 4. Single-segment keys: check blocklist patterns
 *
 * @param key - The field name to check
 * @returns true if the key should be redacted
 *
 * @example
 * ```typescript
 * isSensitiveKey('password')         // true
 * isSensitiveKey('api_key')          // true
 * isSensitiveKey('keyboard')         // false (blocklisted)
 * isSensitiveKey('monkey')           // false (blocklisted)
 * isSensitiveKey('monkey_password')  // true  ("password" is genuine)
 * ```
 */
export function isSensitiveKey(key: string): boolean {
  const lowerKey = key.toLowerCase();
  const segments = lowerKey.split(SEGMENT_SEPARATORS).filter(Boolean);

  // Step 0: A listed multi-segment key, whatever separator joins its segments
  if (MULTI_SEGMENT_KEYS.some((run) => containsRun(segments, run))) return true;

  // Step 1: Check if the key matches any sensitive pattern
  const hasSensitiveMatch = SENSITIVE_KEYS.some((sensitiveKey) => lowerKey.includes(sensitiveKey.toLowerCase()));

  if (!hasSensitiveMatch) return false;

  // Step 2: Exact blocklist match exemption
  for (const blocked of SENSITIVE_KEY_BLOCKLIST) {
    if (lowerKey === blocked.toLowerCase()) return false;
  }

  // Step 3: Compound key analysis
  if (segments.length > 1) {
    return segments.some((segment) => {
      const isSensitive = SENSITIVE_KEYS.some((sk) => segment.includes(sk.toLowerCase()));
      if (!isSensitive) return false;

      // Sensitive here (early-returned otherwise) — keep only if not on the exact-match blocklist.
      return !SENSITIVE_KEY_BLOCKLIST.some((blocked) => segment === blocked.toLowerCase());
    });
  }

  // Step 4: Single segment — check blocklist patterns
  return !BLOCKLIST_PATTERNS.some((pattern) => pattern.test(lowerKey));
}
