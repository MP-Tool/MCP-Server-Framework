/**
 * Auth Types
 *
 * Core type definitions for the framework's authentication and authorization system.
 * Provides the {@link AuthProvider} union type, {@link TokenVerifier} interface,
 * and {@link AuthOptions} configuration.
 *
 * The SDK provides {@link OAuthServerProvider} for full OAuth flows and
 * {@link OAuthTokenVerifier} for token-only verification. This module wraps
 * these into a unified {@link AuthProvider} type for framework use.
 *
 * @module server/auth/types
 */

import type { IncomingHttpHeaders } from "node:http";
import type { OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { RequestHandler } from "express";
import type { DpopVerifier } from "./oauth/dpop.js";
import type { CallerInfo } from "./caller.js";

// Re-export SDK types for consumer convenience
export type { OAuthServerProvider, AuthInfo };

// ============================================================================
// Token Verifier (Extension Point)
// ============================================================================

/**
 * Minimal interface for custom token verification.
 *
 * Implement this to integrate non-OAuth auth (API keys, JWTs, custom tokens)
 * into the framework's auth pipeline. Structurally compatible with the SDK's
 * `OAuthTokenVerifier`.
 *
 * @example
 * ```typescript
 * const apiKeyVerifier: TokenVerifier = {
 *   verifyAccessToken: async (token) => {
 *     const user = await db.users.findByApiKey(token);
 *     if (!user) throw new Error('Invalid API key');
 *     return { token, clientId: user.id, scopes: user.permissions };
 *   },
 * };
 * ```
 */
export interface TokenVerifier {
  /**
   * Verify an access token and return auth information.
   *
   * @param token - The bearer token from the Authorization header
   * @returns Auth info with clientId, scopes, and optional expiry
   * @throws If the token is invalid, expired, or revoked
   */
  verifyAccessToken(token: string): Promise<AuthInfo>;
}

// ============================================================================
// Auth Provider (Union Type)
// ============================================================================

/**
 * Authentication provider — either a full OAuth server or a token verifier.
 *
 * - **`OAuthServerProvider`**: Full OAuth 2.1 flow with authorization,
 *   token exchange, client registration, and token revocation.
 *   Enables `mcpAuthRouter()` for `/authorize`, `/token`, etc.
 *
 * - **`TokenVerifier`**: Token-only verification for custom auth.
 *   Bearer tokens are validated but no OAuth endpoints are mounted.
 *
 * Use {@link isFullOAuthProvider} to discriminate at runtime.
 */
export type AuthProvider = OAuthServerProvider | TokenVerifier;

// ============================================================================
// Type Guards
// ============================================================================

/**
 * Type guard to distinguish a full OAuth provider from a token verifier.
 *
 * Full OAuth providers have a `clientsStore` property (per SDK's
 * `OAuthServerProvider` interface) — token verifiers do not.
 *
 * @param provider - The auth provider to check
 * @returns `true` if the provider offers full OAuth capabilities
 */
export function isFullOAuthProvider(provider: AuthProvider): provider is OAuthServerProvider {
  return "clientsStore" in provider;
}

// ============================================================================
// Request Authenticator (Extension Point)
// ============================================================================

/**
 * Authenticates a request from credentials it carries in its headers — an alternative to
 * an OAuth access token for clients that can only send static headers (e.g. an API key).
 *
 * Authenticators are consulted only for requests **without** an `Authorization: Bearer`
 * token; a request that presents a token is always decided by the token path. A request
 * that carries no credential of any authenticator falls through to the regular bearer
 * challenge (401).
 *
 * Guessing is locked out per client address: one that presents 20 different wrong credentials
 * within 15 minutes gets 429 until the window ends. A credential accepted within the last day
 * still passes, and one that was just rejected is answered without calling
 * {@link RequestAuthenticator.authenticate} again for a minute.
 *
 * @example
 * ```typescript
 * const apiKeyHeader: RequestAuthenticator = {
 *   name: 'api-key',
 *   credential: (headers) => (typeof headers['x-api-key'] === 'string' ? headers['x-api-key'] : undefined),
 *   authenticate: async (headers, caller) => {
 *     const user = await lookupApiKey(headers['x-api-key'] as string, caller.remoteAddress);
 *     return user ? { token: '', clientId: user.id, scopes: user.scopes } : null;
 *   },
 * };
 * ```
 */
export interface RequestAuthenticator {
  /** Short name of the scheme, used in logs and audit entries (e.g. `"api-key"`). */
  readonly name: string;
  /**
   * The request's credential of this scheme, everything that is verified together (e.g. key and
   * secret joined), or `undefined` when it carries none. Must be cheap and must not verify
   * anything: it decides whether {@link authenticate} is responsible, and identifies the
   * credential for the lockout, which keeps only a keyed digest of it.
   */
  credential(headers: IncomingHttpHeaders): string | undefined;
  /**
   * Verify the credential of a request that has one ({@link credential}).
   *
   * @param headers - The request's headers
   * @param caller - Who is asking: pass `caller.remoteAddress` on to the service that checks
   *   the credential, so that it limits each caller rather than this server
   * @returns {@link AuthInfo} when the credential is valid, `null` when it is not (the
   *   request is rejected with 401 and counts toward the lockout of the client's address).
   *   Throw {@link TooManyAttemptsError} when that service refuses further attempts for now
   *   (the client gets 429); anything else thrown is a server error. Neither counts toward
   *   the lockout.
   */
  authenticate(headers: IncomingHttpHeaders, caller: CallerInfo): Promise<AuthInfo | null>;
}

// ============================================================================
// Authorization Server Features
// ============================================================================

/**
 * Client authentication with a key (`private_key_jwt`, RFC 7523) at the token and
 * revocation endpoints.
 */
export interface ClientAssertionSupport {
  /** Authenticates a request that carries a client assertion; mounted in front of both endpoints. */
  readonly handler: RequestHandler;
  /** Signature algorithms accepted on a client assertion — announced in the server metadata. */
  readonly signingAlgorithms: readonly string[];
}

/** DPoP (RFC 9449): access tokens bound to a key of the client. */
export interface DpopSupport {
  /**
   * Validates DPoP proofs. With it the protected endpoints accept `Authorization: DPoP` and
   * refuse a bound token presented as a bearer token.
   */
  readonly verifier: DpopVerifier;
  /**
   * Validates the proof of a token request and makes its key known to the provider issuing
   * the tokens; mounted in front of the token endpoint. Present when the authorization
   * server is this framework's own.
   */
  readonly tokenHandler?: RequestHandler | undefined;
}

// ============================================================================
// Consumer Extension Type
// ============================================================================

/**
 * Extra data attached to the auth context by the consumer.
 *
 * Populated via the `onAuthenticated` hook, this allows consumers to
 * map OAuth `clientId`/`scopes` to their own user model, permissions,
 * or any additional data needed in tool handlers.
 *
 * @example
 * ```typescript
 * auth: {
 *   onAuthenticated: async (authInfo) => ({
 *     userId: await resolveUser(authInfo.clientId),
 *     role: 'admin',
 *     permissions: ['read', 'write', 'deploy'],
 *   }),
 * }
 * ```
 */
export type AuthenticatedExtra = Record<string, unknown>;

// ============================================================================
// Auth Options
// ============================================================================

/**
 * Authentication configuration for the server.
 *
 * Passed via `ServerOptions.auth` or `McpServerBuilder.withAuthOptions()`.
 *
 * @example External OAuth provider (e.g. GitHub via SDK's ProxyOAuthServerProvider)
 * ```typescript
 * import { ProxyOAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/providers/proxyProvider.js';
 *
 * const github = new ProxyOAuthServerProvider({ endpoints, verifyAccessToken, getClient });
 * createServer({
 *   name: 'my-server',
 *   version: '1.0.0',
 *   transport: { mode: 'http' },
 *   auth: {
 *     provider: github,
 *     issuerUrl: new URL('https://github.com'),
 *     requiredScopes: ['read:user'],
 *   },
 * });
 * ```
 *
 * @example Custom header auth (e.g. X-API-Key)
 * ```typescript
 * createServer({
 *   name: 'my-server',
 *   version: '1.0.0',
 *   transport: { mode: 'http' },
 *   auth: {
 *     provider: myApiKeyVerifier,
 *     headerName: 'X-API-Key',
 *   },
 * });
 * ```
 *
 * @example Token verification only (Bearer)
 * ```typescript
 * createServer({
 *   name: 'my-server',
 *   version: '1.0.0',
 *   transport: { mode: 'http' },
 *   auth: {
 *     provider: myJwtVerifier,
 *   },
 * });
 * ```
 */
export interface AuthOptions {
  /**
   * Master switch for authentication. When `false`, the framework mounts neither the auth
   * middleware nor the OAuth routes — the server runs open. Treated as `true` when omitted.
   * Lets a consumer pass a fully-resolved auth config but keep it inert, and guards against
   * accidentally serving authenticated routes when auth was meant to be off.
   */
  readonly enabled?: boolean;

  /** Authentication provider (full OAuth or token verifier) */
  readonly provider: AuthProvider;

  /**
   * Global required scopes for the `/mcp` endpoint.
   *
   * All requests to `/mcp` must have tokens with these scopes.
   * Per-capability scopes can be set via `requiredScopes` on tool, resource, and prompt definitions.
   */
  readonly requiredScopes?: string[];

  /**
   * When `true`, capability list handlers (`tools/list`, `resources/list`, `prompts/list`)
   * filter out entries whose `requiredScopes` are not satisfied by the requesting user's token.
   *
   * **Default: `false`** (spec-konform — all capabilities are listed regardless of scopes).
   * Enforcement always happens at execution time (403), independent of this setting.
   * A list shows what a call would allow: requests without auth and without `anonymousScopes`
   * (stdio) are not gated, so they see everything.
   *
   * Enable this for UIs that should only show actionable items to users.
   */
  readonly scopeFilterCapabilities?: boolean;

  /**
   * OAuth issuer URL (Authorization Server identifier).
   *
   * Required for full OAuth providers. Used as the `issuer` in
   * OAuth Authorization Server Metadata (RFC 8414).
   * Must use HTTPS scheme and have no query or fragment components.
   */
  readonly issuerUrl?: URL;

  // The RFC 9728 Protected Resource Metadata URL is not a consumer option: the server
  // derives it from `issuerUrl.origin` (`{origin}/.well-known/oauth-protected-resource`),
  // which in turn comes from the public base URL (`MCP_BASE_URL`).

  /**
   * Custom header name for token extraction.
   *
   * When set, the framework extracts the token from this header instead of
   * the standard `Authorization: Bearer <token>` header. Only allowed with
   * {@link TokenVerifier} providers (not with full OAuth providers).
   *
   * @example `'X-API-Key'` — extracts the value of the `X-API-Key` header
   */
  readonly headerName?: string;

  /**
   * Hook called after successful token verification.
   *
   * Use this to map OAuth `clientId`/`scopes` to your own user model.
   * The returned data is available in tool handlers via `context.auth.extra`.
   *
   * @param authInfo - Verified auth info from the token
   * @returns Extra data for `context.auth.extra`, or `undefined`
   */
  readonly onAuthenticated?: (authInfo: AuthInfo) => Promise<AuthenticatedExtra | undefined>;

  /**
   * Express handler for the OAuth callback route (`GET /callback`).
   *
   * Required for OAuth providers that use server-side callbacks (e.g.,
   * GitHub, Google) where the upstream provider redirects back to the
   * MCP server rather than directly to the MCP client.
   *
   * The handler receives the authorization code from the upstream provider
   * and redirects the user to the MCP client's redirect_uri.
   *
   * Only effective when a full OAuth provider is configured.
   */
  readonly callbackHandler?: RequestHandler;

  /**
   * Express handler that starts a sign-in at an upstream provider (`POST /authorize/upstream`).
   *
   * Provided by {@link createOAuthProvider} (as `upstreamLoginHandler`) when providers are
   * configured. Mounted only alongside a full OAuth provider.
   */
  readonly upstreamLoginHandler?: RequestHandler;

  /**
   * Express handler for the local username/password login route (`POST /authorize/local`).
   *
   * Provided by {@link createOAuthProvider} (as `localLoginHandler`) when a `localLogin`
   * verifier is configured. Mounted only alongside a full OAuth provider.
   */
  readonly localLoginHandler?: RequestHandler;

  /**
   * Express handler for the OAuth `client_credentials` grant on `POST /token`.
   *
   * Provided by {@link createOAuthProvider} (as `clientCredentialsHandler`) when
   * `clientCredentials` is configured. Mounted in front of the standard token handler, and
   * `client_credentials` is then announced in the authorization server metadata. Only
   * effective when a full OAuth provider is configured.
   */
  readonly clientCredentialsHandler?: RequestHandler;

  /**
   * Express handler that lets a machine client revoke a token it was issued with the
   * `client_credentials` grant (`POST /revoke`).
   *
   * Provided by {@link createOAuthProvider} (as `clientCredentialsRevocationHandler`) when
   * `clientCredentials` is configured. Mounted in front of the standard revocation handler,
   * which only knows the clients of the authorization-code flow.
   */
  readonly clientCredentialsRevocationHandler?: RequestHandler;

  /**
   * Client authentication with a key (`private_key_jwt`) at the token and revocation
   * endpoints. Provided by {@link createOAuthProvider} as part of `authOptions`.
   */
  readonly clientAssertion?: ClientAssertionSupport;

  /**
   * Whether the authorization server accepts clients that identify themselves by URL
   * (Client ID Metadata Documents) — announced in the server metadata, which is what makes
   * clients use it. Provided by {@link createOAuthProvider} as part of `authOptions`.
   */
  readonly clientIdMetadataDocuments?: boolean;

  /**
   * DPoP (RFC 9449). Provided by {@link createOAuthProvider} as part of `authOptions`; with
   * a token verifier of your own, pass a verifier from `createDpopVerifier()` and return the
   * key a token is bound to as `cnf.jkt` (see `SenderConstrainedAuthInfo`).
   */
  readonly dpop?: DpopSupport;

  /**
   * Scopes this server works with, announced as `scopes_supported` in the authorization
   * server metadata (RFC 8414) and the protected resource metadata (RFC 9728). MCP clients
   * request these when the 401 challenge names none. Defaults to {@link requiredScopes}.
   */
  readonly scopesSupported?: readonly string[];

  /**
   * Additional, non-OAuth ways to authenticate a request from its headers (e.g. an API key).
   *
   * Off unless set. Consulted only when the request carries no `Authorization: Bearer`
   * token, in order; see {@link RequestAuthenticator}. Applies to the MCP transport routes.
   */
  readonly requestAuthenticators?: readonly RequestAuthenticator[];
}
