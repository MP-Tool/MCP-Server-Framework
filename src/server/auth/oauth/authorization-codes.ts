/**
 * Authorization codes: what each one stands for, and the rules for redeeming it.
 *
 * A completed sign-in becomes a code that carries the authorization request it answers and the
 * principal who signed in. The client redeems it at the token endpoint, and only as the request
 * said: same client, and when it repeats them, the same redirect URI and resource.
 *
 * @module server/auth/oauth/authorization-codes
 */

import crypto from "node:crypto";
import type { Response } from "express";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { InvalidGrantError, InvalidTargetError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { authorizationResponseIssuer } from "./http.js";
import { authorizationRequestOf, type AuthorizationRequest } from "./sign-in.js";
import { BoundedMap } from "../../../utils/bounded-map.js";
import type { RevalidatePrincipal } from "./token-store.js";

/** What an authorization code stands for: the request it answers and who signed in. */
export interface CodeContext extends AuthorizationRequest {
  /** How the person signed in (login method id or provider name) — for logs. */
  readonly via: string;
  readonly createdAt: number;
  /** The principal established at sign-in. */
  readonly authInfo: AuthInfo;
  /** Re-validation hook of the way the person signed in. */
  readonly revalidate?: RevalidatePrincipal | undefined;
}

/** See {@link createAuthorizationCodes}. */
export interface AuthorizationCodes {
  /** Issues a code for a completed sign-in and returns the redirect back to the client. */
  issue(
    request: AuthorizationRequest,
    redirectUrl: URL,
    via: string,
    authInfo: AuthInfo,
    revalidate: RevalidatePrincipal | undefined,
    res: Response,
  ): string;
  /** The PKCE challenge of a code, which stays redeemable: the SDK checks PKCE before it redeems. */
  challengeFor(client: OAuthClientInformationFull, code: string): string;
  /**
   * Consumes a code. Checks come first: a client the code was not issued to must not be able to
   * burn it for the legitimate one.
   *
   * @param repeated - What the token request says, to be held to the authorization request
   */
  redeem(
    client: OAuthClientInformationFull,
    code: string,
    repeated: {
      readonly redirectUri?: string | undefined;
      readonly resource?: URL | undefined;
      readonly dpopKey?: string | undefined;
    },
  ): CodeContext;
  /** Drops codes that were never redeemed. */
  evictExpired(): void;
}

/**
 * @param options.maxCodes - How many unredeemed codes are kept
 * @param options.ttlMs - How long a code stays redeemable
 * @param options.isOwnResource - Whether a resource indicator identifies this server (RFC 8707)
 */
export function createAuthorizationCodes(options: {
  readonly maxCodes: number;
  readonly ttlMs: number;
  readonly isOwnResource: (resource: URL) => boolean;
}): AuthorizationCodes {
  const { ttlMs, isOwnResource } = options;
  const contexts = new BoundedMap<string, CodeContext>(options.maxCodes);

  function live(code: string): CodeContext {
    const ctx = contexts.get(code);
    if (!ctx) throw new InvalidGrantError("Authorization code invalid or expired");
    if (Date.now() - ctx.createdAt > ttlMs) throw new InvalidGrantError("Authorization code expired");
    return ctx;
  }

  /** RFC 6749 §4.1.3: the redeeming client is held to the authorization request. */
  function assertBoundTo(
    ctx: CodeContext,
    client: OAuthClientInformationFull,
    redirectUri?: string,
    resource?: URL,
  ): void {
    if (ctx.clientId !== client.client_id) {
      throw new InvalidGrantError("Authorization code was not issued to this client");
    }
    if (redirectUri !== undefined && redirectUri !== ctx.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    if (resource !== undefined) {
      if (!isOwnResource(resource)) throw new InvalidTargetError("resource does not identify this server");
      if (ctx.resource !== undefined && ctx.resource.href !== resource.href) {
        throw new InvalidTargetError("resource does not match the authorization request");
      }
    }
  }

  return {
    issue(request, redirectUrl, via, authInfo, revalidate, res) {
      const code = crypto.randomUUID();
      contexts.set(code, { ...authorizationRequestOf(request), via, createdAt: Date.now(), authInfo, revalidate });
      return authorizationResponseUrl(redirectUrl, code, request.state, res);
    },

    challengeFor(client, code) {
      const ctx = live(code);
      assertBoundTo(ctx, client);
      return ctx.codeChallenge;
    },

    redeem(client, code, { redirectUri, resource, dpopKey }) {
      let ctx: CodeContext;
      try {
        ctx = live(code);
      } catch (error) {
        contexts.delete(code);
        throw error;
      }
      assertBoundTo(ctx, client, redirectUri, resource);
      // RFC 9449 §10: a code requested for a DPoP key is redeemed with a proof of that key.
      if (ctx.dpopKey !== undefined && ctx.dpopKey !== dpopKey) {
        throw new InvalidGrantError("Authorization code is bound to a DPoP key that this request did not prove");
      }
      contexts.delete(code);
      return ctx;
    },

    evictExpired() {
      contexts.evictExpired(ttlMs, (ctx) => ctx.createdAt);
    },
  };
}

/**
 * Builds the authorization response the user agent is sent back to the client with:
 * `code`, the client's `state`, and — when the server announced it — the issuer (RFC 9207).
 */
function authorizationResponseUrl(redirectUrl: URL, code: string, state: string, res: Response): string {
  redirectUrl.searchParams.set("code", code);
  if (state) redirectUrl.searchParams.set("state", state);
  const issuer = authorizationResponseIssuer(res);
  if (issuer !== undefined) redirectUrl.searchParams.set("iss", issuer);
  return redirectUrl.toString();
}
