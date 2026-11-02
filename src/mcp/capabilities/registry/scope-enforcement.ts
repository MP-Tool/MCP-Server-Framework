/**
 * Scope Enforcement for SDK Bindings
 *
 * Centralizes RBAC scope checking used by tool, resource, and prompt registries.
 * This is the internal enforcement layer — for consumer-facing guards,
 * see `server/auth/guards.ts` (requireAuth, requireScope, hasScope).
 *
 * @module mcp/capabilities/registry/scope-enforcement
 * @internal
 */

import { AuthorizationError } from "../../../errors/index.js";
import { auditActor, logAuditEvent } from "../../../logger/audit/index.js";
import type { Logger } from "../../../logger/index.js";
import { missingScopes } from "../../../utils/scopes.js";

// ============================================================================
// Types
// ============================================================================

/**
 * Minimal auth info shape from SDK's `extra.authInfo`.
 * Kept intentionally loose to match all SDK callback signatures.
 * @internal
 */
export interface SdkAuthInfo {
  readonly scopes?: readonly string[];
  readonly clientId?: string;
  readonly extra?: Record<string, unknown>;
}

/**
 * The request a scope check runs for, from the SDK's `extra`.
 * @internal
 */
export interface ScopeCheckRequest {
  readonly sessionId?: string | undefined;
  readonly requestId?: string | number | undefined;
  readonly authInfo?: SdkAuthInfo | undefined;
}

/**
 * The capability a scope check runs for.
 * @internal
 */
export interface ScopedCapability {
  /** Scopes required by the definition (AND logic) */
  readonly requiredScopes: readonly string[] | undefined;
  /** Label for log messages and the audit record */
  readonly type: "Tool" | "TaskTool" | "Resource" | "Prompt";
  /** Name or URI of the capability */
  readonly name: string;
}

/**
 * What a scope check needs from the registry's bind options.
 * @internal
 */
export interface ScopeCheckOptions {
  readonly logger: Logger;
  readonly anonymousScopes?: readonly string[] | undefined;
}

// ============================================================================
// Constants
// ============================================================================

const AUTH_SCOPE_DENIED = "%s [%s] requires scopes [%s] but token has [%s]";

// ============================================================================
// Enforcement
// ============================================================================

/**
 * The auth info a scope check runs against: the request's own, or — for an anonymous
 * request — the server's restricted anonymous scope set, so the same RBAC gates anonymous
 * traffic without fabricating an identity. `undefined` (no auth and no anonymous scope set)
 * leaves enforcement off, as on stdio or an unrestricted server.
 */
function scopeSubject(
  authInfo: SdkAuthInfo | undefined,
  anonymousScopes: readonly string[] | undefined,
): SdkAuthInfo | undefined {
  return authInfo ?? (anonymousScopes ? { scopes: anonymousScopes } : undefined);
}

/**
 * Checks that the request holds all scopes the capability requires.
 * Throws {@link AuthorizationError}, logs a warning and writes a `permission.denied` audit
 * record if not: a refused call reaches no handler and no `tool.call` record.
 *
 * @throws {@link AuthorizationError} when required scopes are not satisfied
 * @internal
 */
export function checkScopes(
  { requiredScopes, type, name }: ScopedCapability,
  request: ScopeCheckRequest,
  { logger, anonymousScopes }: ScopeCheckOptions,
): void {
  const subject = scopeSubject(request.authInfo, anonymousScopes);
  if (!requiredScopes || requiredScopes.length === 0 || !subject) {
    return;
  }

  const tokenScopes = subject.scopes ?? [];
  const missing = missingScopes(requiredScopes, tokenScopes);

  if (missing.length > 0) {
    logger.warn(AUTH_SCOPE_DENIED, type, name, requiredScopes.join(","), tokenScopes.join(","));
    logAuditEvent({
      category: "permission",
      action: "permission.denied",
      outcome: "denied",
      target: name,
      ...(request.requestId !== undefined && { requestId: String(request.requestId) }),
      actor: auditActor(request.sessionId, { authInfo: subject, extra: subject.extra }),
      detail: { capability: type, requiredScopes, missingScopes: missing },
    });
    throw AuthorizationError.insufficientScope(requiredScopes, tokenScopes);
  }
}

// ============================================================================
// List Filtering
// ============================================================================

/**
 * Whether {@link checkScopes} would let a request through, for the scope-filtered lists: a list
 * shows what a call would allow, so it stays complete where calls are not gated (stdio, an
 * unrestricted server).
 *
 * @internal
 */
export function isPermitted(
  requiredScopes: readonly string[],
  authInfo: SdkAuthInfo | undefined,
  anonymousScopes: readonly string[] | undefined,
): boolean {
  const subject = scopeSubject(authInfo, anonymousScopes);
  if (!subject) return true;
  return missingScopes(requiredScopes, subject.scopes ?? []).length === 0;
}
