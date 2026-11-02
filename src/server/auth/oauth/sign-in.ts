/**
 * What every way of signing in shares: the authorization request a sign-in answers, the
 * pending sign-in the login page belongs to, and a few helpers around them.
 *
 * Internal to `oauth/` — used by the engine (`./core.ts`) and by the sign-in through a
 * provider (`./upstream-login.ts`).
 *
 * @module server/auth/oauth/sign-in
 */

import type { Response } from "express";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { logAuditEvent } from "../../../logger/audit/index.js";
import type { LoginMethodDescriptor } from "../login.js";
import type { RevalidatePrincipal } from "./token-store.js";

/**
 * What an authorization request asked for. Captured once at `/authorize` (where the SDK has
 * validated client and redirect URI) and carried unchanged to the authorization code, so the
 * token endpoint can hold the client to it.
 */
export interface AuthorizationRequest {
  /** `client_id` the request was made by — the only client that may redeem the code. */
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeChallenge: string;
  /** Requested scopes (may be empty). */
  readonly scopes: readonly string[];
  /** RFC 8707 resource the client wants the token for, already validated. */
  readonly resource?: URL | undefined;
  /**
   * Thumbprint of the DPoP key the client announced with `dpop_jkt` (RFC 9449 §10): the code
   * is then redeemable only together with a proof of that key.
   */
  readonly dpopKey?: string | undefined;
}

/** A pending sign-in: the authorization request plus what the login page shows. */
export interface LoginTransaction extends AuthorizationRequest {
  readonly clientName?: string | undefined;
  /**
   * For a client that identifies itself by URL: the host its metadata document — and with
   * it the name shown on the login page — comes from.
   */
  readonly clientIdHost?: string | undefined;
  /**
   * The `/authorize` URL the login page was requested with — what the page is rendered
   * with again after a failed attempt. Kept here rather than taken from what a form posts
   * back: a value the server already knows does not have to be trusted on its return.
   */
  readonly authorizeUrl: string;
  /**
   * Digest of the cookie value of the browser the login page was rendered for. Set when
   * providers are on offer: only that browser may start and finish a provider sign-in.
   */
  readonly browserBinding?: string | undefined;
  readonly createdAt: number;
}

/** The authorization requests whose login page is showing, which every way of signing in works on. */
export interface PendingSignIns {
  /** The pending sign-in a login-page form belongs to, or `undefined` when unknown or expired. */
  pending(key: string): LoginTransaction | undefined;
  /** Files a new pending sign-in. */
  begin(key: string, txn: LoginTransaction): void;
  /** Restarts the clock of a pending sign-in — the person is on their way to the provider. */
  extend(key: string, txn: LoginTransaction): void;
  /**
   * The login page of a pending sign-in.
   *
   * @param activeMethod - The credential method to show first
   * @param message - What went wrong, when showing it again
   */
  page(txn: LoginTransaction, activeMethod?: LoginMethodDescriptor, message?: string): string;
  /**
   * Completes a pending sign-in: issues this server's authorization code for the principal
   * and returns where to send the browser. One sign-in per authorization request.
   */
  complete(
    key: string,
    request: AuthorizationRequest,
    redirectUrl: URL,
    via: string,
    authInfo: AuthInfo,
    revalidate: RevalidatePrincipal | undefined,
    res: Response,
  ): string;
  /** Drops sign-ins nobody finished. */
  evictExpired(): void;
}

/**
 * Key under which a pending sign-in is filed: exactly the values the login page's forms
 * round-trip. The PKCE challenge is unique per authorization request, so the tuple
 * identifies one request without the forms having to carry an extra field.
 */
export function loginTransactionKey(
  request: Pick<AuthorizationRequest, "codeChallenge" | "redirectUri" | "state">,
): string {
  return JSON.stringify([request.codeChallenge, request.redirectUri, request.state]);
}

/** Copies just the authorization-request fields of a pending sign-in. */
export function authorizationRequestOf(source: AuthorizationRequest): AuthorizationRequest {
  return {
    clientId: source.clientId,
    redirectUri: source.redirectUri,
    state: source.state,
    codeChallenge: source.codeChallenge,
    scopes: source.scopes,
    ...(source.resource !== undefined && { resource: source.resource }),
    ...(source.dpopKey !== undefined && { dpopKey: source.dpopKey }),
  };
}

/** Records a sign-in that did not come about — refused, or failed on the way — in the audit trail. */
export function auditLoginRejected(detail: Record<string, unknown>, outcome: "denied" | "failure" = "denied"): void {
  logAuditEvent({ category: "auth", action: "login", outcome, detail });
}

/** A non-empty string form field, or `undefined`. */
export function formValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The message of whatever was thrown. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What a person reads when a form does not belong to a pending sign-in. */
export const SIGN_IN_UNKNOWN_TEXT = "This sign-in request is unknown or has expired. Start again from your MCP client.";

/** What a person reads when a sign-in continues in another browser than it started in. */
export const SIGN_IN_FOREIGN_BROWSER_TEXT =
  "This sign-in was started in a different browser. Start again from your MCP client.";
