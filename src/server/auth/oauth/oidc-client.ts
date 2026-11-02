/**
 * Relying-party steps of a sign-in at an identity provider.
 *
 * What this server does when it sends a person to an upstream provider to authenticate:
 * PKCE, the OIDC `nonce`, redeeming the authorization code, validating the ID token
 * (OpenID Connect Core §3.1.3.7) and reading the profile of an OAuth2-only provider.
 *
 * Used by the HTTP login flow (`./core.ts`) and the stdio browser login
 * (`../browser-login.ts`), so both establish an identity by the same rules.
 *
 * @module server/auth/oauth/oidc-client
 */

import crypto from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { assertJsonContentType, fetchToken, OAUTH_FETCH_TIMEOUT_MS, parseTokenResponse } from "./http.js";
import type { TokenResponse } from "./http.js";

// ============================================================================
// Constants
// ============================================================================

/**
 * Signature algorithms accepted on a JWT that says who somebody is — an ID token, a client
 * assertion, a DPoP proof. Asymmetric only: a token "signed" with a shared secret (HS*)
 * proves nothing about who made it once that secret is known to anybody else.
 */
export const ASYMMETRIC_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
] as const;

/** Clock difference tolerated between this server and the provider, in seconds. */
export const CLOCK_TOLERANCE_SECONDS = 60;

/**
 * Oldest ID token accepted, in seconds since it was issued. A token is redeemed right after
 * the provider mints it; an old one was not minted for this sign-in.
 */
const MAX_ID_TOKEN_AGE_SECONDS = 10 * 60;

// ============================================================================
// Random Values and PKCE
// ============================================================================

/** A URL-safe random string with `bytes` bytes of entropy (state, nonce, binding values). */
export function randomUrlSafe(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

/** SHA-256 of `value`, base64url — for PKCE challenges and for storing a value by digest. */
export function sha256Base64Url(value: string): string {
  return crypto.createHash("sha256").update(value).digest("base64url");
}

/** A PKCE verifier and its S256 challenge (RFC 7636). */
export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
}

/** Creates a fresh PKCE pair for one authorization request. */
export function createPkcePair(): PkcePair {
  const verifier = randomUrlSafe(48);
  return { verifier, challenge: sha256Base64Url(verifier) };
}

// ============================================================================
// Authorization Code Redemption
// ============================================================================

/** How this server authenticates itself at the provider's token endpoint. */
export type TokenEndpointAuthMethod = "client_secret_basic" | "client_secret_post";

/** Input for {@link redeemAuthorizationCode}. */
export interface CodeRedemption {
  readonly tokenUrl: string;
  readonly clientId: string;
  /** Omit for a public client (PKCE only). */
  readonly clientSecret?: string | undefined;
  readonly code: string;
  /** PKCE verifier of the authorization request, when a challenge was sent. */
  readonly codeVerifier?: string | undefined;
  /** The exact redirect URI the authorization request used. */
  readonly redirectUri: string;
  /** Body encoding of the token request. @default "form" */
  readonly contentType?: "form" | "json" | undefined;
  /** @default "client_secret_post" */
  readonly clientAuth?: TokenEndpointAuthMethod | undefined;
}

/**
 * Picks the client authentication method for a provider's token endpoint.
 *
 * `client_secret_post` wherever the provider offers it: HTTP Basic requires the credentials
 * to be form-encoded first (RFC 6749 §2.3.1), which providers implement inconsistently — a
 * secret with special characters then fails at some of them. Without a statement from the
 * provider the OIDC default applies, which is Basic.
 *
 * @param supported - `token_endpoint_auth_methods_supported` of the provider, if it publishes one
 */
export function selectTokenEndpointAuth(supported: readonly string[] | undefined): TokenEndpointAuthMethod {
  if (supported === undefined) return "client_secret_basic";
  return supported.includes("client_secret_post") ? "client_secret_post" : "client_secret_basic";
}

/** `application/x-www-form-urlencoded` encoding of one Basic credential component. */
function formEncode(value: string): string {
  return encodeURIComponent(value).replace(/%20/g, "+");
}

/**
 * Redeems an authorization code at the provider's token endpoint.
 *
 * @returns The parsed token response (always has an `access_token`)
 * @throws When the provider answers with an error or an unusable response
 */
export async function redeemAuthorizationCode(redemption: CodeRedemption): Promise<TokenResponse> {
  const { clientId, clientSecret } = redemption;
  const params: Record<string, string> = {
    grant_type: "authorization_code",
    code: redemption.code,
    redirect_uri: redemption.redirectUri,
    ...(redemption.codeVerifier !== undefined && { code_verifier: redemption.codeVerifier }),
  };
  const headers: Record<string, string> = {};

  if (clientSecret !== undefined && redemption.clientAuth === "client_secret_basic") {
    const credentials = `${formEncode(clientId)}:${formEncode(clientSecret)}`;
    headers["Authorization"] = `Basic ${Buffer.from(credentials, "utf-8").toString("base64")}`;
  } else {
    params["client_id"] = clientId;
    if (clientSecret !== undefined) params["client_secret"] = clientSecret;
  }

  const response = await fetchToken(redemption.tokenUrl, params, redemption.contentType ?? "form", headers);
  return parseTokenResponse(response, "code redemption");
}

// ============================================================================
// ID Token Validation
// ============================================================================

/** Input for {@link createIdTokenVerifier}. */
export interface IdTokenVerifierOptions {
  /** The provider's issuer identifier, exactly as its discovery document states it. */
  readonly issuer: string;
  /** Where the provider publishes its signing keys. */
  readonly jwksUri: string;
  /** This server's client id at the provider — the audience the token must be issued to. */
  readonly clientId: string;
  /** `id_token_signing_alg_values_supported` of the provider, if it publishes one. */
  readonly supportedAlgorithms?: readonly string[] | undefined;
}

/** Validates the ID tokens of one provider. */
export interface IdTokenVerifier {
  /**
   * Validates an ID token and returns its claims.
   *
   * @param idToken - The token as received from the token endpoint
   * @param expectedNonce - The nonce this server sent with the authorization request
   * @throws When the token fails any check of OpenID Connect Core §3.1.3.7
   */
  verify(idToken: string, expectedNonce: string): Promise<Record<string, unknown>>;
}

/**
 * Creates the verifier for a provider's ID tokens. The provider's keys are fetched on first
 * use and cached; an unknown key id triggers a refresh, so key rotation needs no restart.
 */
export function createIdTokenVerifier(options: IdTokenVerifierOptions): IdTokenVerifier {
  const { issuer, clientId } = options;
  const keys = createRemoteJWKSet(new URL(options.jwksUri), { timeoutDuration: OAUTH_FETCH_TIMEOUT_MS });
  const offered = options.supportedAlgorithms;
  const algorithms = ASYMMETRIC_ALGORITHMS.filter((alg) => offered === undefined || offered.includes(alg));

  return {
    async verify(idToken: string, expectedNonce: string): Promise<Record<string, unknown>> {
      // Signature, issuer, audience, expiry and age (§3.1.3.7 steps 2, 3, 6–10).
      const { payload } = await jwtVerify(idToken, keys, {
        issuer,
        audience: clientId,
        algorithms: [...algorithms],
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        maxTokenAge: MAX_ID_TOKEN_AGE_SECONDS,
        requiredClaims: ["sub", "exp", "iat"],
      });

      // Steps 4–5: a token for several audiences must name this client as the party it was
      // issued to, and a named authorized party must be this client.
      const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
      const authorizedParty = payload["azp"];
      if (audiences.length > 1 && authorizedParty === undefined) {
        throw new Error("ID token has several audiences but names no authorized party (azp)");
      }
      if (authorizedParty !== undefined && authorizedParty !== clientId) {
        throw new Error("ID token was issued to a different client (azp)");
      }

      // Step 11: the token answers the very authorization request this server sent.
      if (typeof payload["nonce"] !== "string" || payload["nonce"] !== expectedNonce) {
        throw new Error("ID token nonce does not match the authorization request");
      }
      return payload;
    },
  };
}

// ============================================================================
// Profile of an OAuth2-only Provider
// ============================================================================

/**
 * Reads the profile the provider holds for the person an access token was just issued for.
 *
 * The token comes straight from the provider's token endpoint, in answer to this server's
 * own authorization code — which is what makes the profile a statement about the person who
 * signed in. Never call this with a token a client presented.
 *
 * @param userinfoUrl - The provider's UserInfo / profile endpoint
 * @param accessToken - The access token from the code redemption
 * @returns The profile as a plain object
 */
export async function fetchUserProfile(userinfoUrl: string, accessToken: string): Promise<Record<string, unknown>> {
  const response = await fetch(userinfoUrl, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json", "User-Agent": "mcp-server" },
    signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Profile request failed (HTTP ${response.status})`);
  assertJsonContentType(response, "profile endpoint");
  const profile: unknown = await response.json();
  if (typeof profile !== "object" || profile === null || Array.isArray(profile)) {
    throw new Error("Profile endpoint did not return an object");
  }
  return profile as Record<string, unknown>;
}
