/**
 * Error Helpers
 *
 * What to do with a thrown value, which can be anything.
 *
 * @module utils/error-helpers
 */

/**
 * The message of whatever was thrown.
 *
 * @param error - The caught value
 * @param fallback - Text for something that is no `Error`, instead of its string form
 */
export function errorMessage(error: unknown, fallback?: string): string {
  return error instanceof Error ? error.message : (fallback ?? String(error));
}

/** The caught value as an `Error`, wrapping anything else. */
export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
