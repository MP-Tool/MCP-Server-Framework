/**
 * Scope Calculation
 *
 * The one calculation behind every scope check, whichever layer runs it.
 *
 * @module utils/scopes
 */

/** The required scopes that are not granted. */
export function missingScopes(required: readonly string[], granted: readonly string[]): string[] {
  return required.filter((scope) => !granted.includes(scope));
}
