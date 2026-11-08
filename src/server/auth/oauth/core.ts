/**
 * OAuth Provider Core — this server's own authorization server.
 *
 * Every access token a client of this server holds was issued here, for this server
 * (see `./token-store.ts`). What differs is only how a person or machine proves who they
 * are before a token is issued:
 *
 * - **credential login** — an identifier/secret pair typed into the login page,
 * - **sign-in through an upstream provider** — the person authenticates at an identity
 *   provider (OIDC, GitHub, …); the provider tells this server who they are, nothing more,
 * - **client credentials** — a machine client authenticates at the token endpoint.
 *
 * Sign-in through a provider (server-side callback):
 *   Client → MCP /authorize            login page: who is asking, which ways to sign in
 *   Browser → MCP /authorize/upstream  the person picks a provider (their consent for this client)
 *   MCP → Provider /authorize          PKCE + nonce + state, bound to this browser
 *   Provider → MCP /callback           code redeemed at once, ID token validated
 *   MCP → Client callback              this server's own authorization code
 *   Client → MCP /token                this server's own tokens
 *
 * A token a provider issued is never accepted at this server; the provider's tokens are used
 * once, to learn who signed in, and are not kept.
 *
 * This module wires the authorization server together and answers the SDK's provider calls.
 * Around it:
 *
 * - `./types.ts` — what consumers configure and receive
 * - `./provider.ts` — the public {@link createOAuthProvider} factory (presets, OIDC discovery)
 * - `./pending-sign-ins.ts` — the authorization requests whose login page is showing
 * - `./authorization-codes.ts` — what a code stands for and the rules for redeeming it
 * - `./client-store.ts` — the clients of this server and their keys
 * - `./local-login.ts` — the credential forms on the login page
 * - `./upstream-login.ts` — the two steps of a sign-in through a provider
 * - `./browser-binding.ts` — ties such a sign-in to the browser it was started in
 * - `./oidc-client.ts` — PKCE, nonce, code redemption, ID-token validation
 * - `./token-store.ts` — every token this server issues
 * - `./client-credentials.ts` — the grant for machine clients
 * - `./client-metadata.ts` — clients that identify themselves by URL (metadata documents)
 * - `./client-assertion.ts` — clients that authenticate with a key (`private_key_jwt`)
 * - `./dpop.ts` — tokens bound to a key of the client (DPoP)
 *
 * @module server/auth/oauth/core
 */

import type { Request, Response, RequestHandler } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthTokenRevocationRequest } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
  InvalidTokenError,
  TooManyRequestsError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { defaultLoginPage } from "../login.js";
import type { LoginPageRenderer, SelectableProvider } from "../login.js";
import { logger as baseLogger } from "../../../logger/index.js";
import { createAuthorizationCodes } from "./authorization-codes.js";
import { createBrowserBinding } from "./browser-binding.js";
import { CLIENT_ASSERTION_ALGORITHMS, createClientAssertionHandler } from "./client-assertion.js";
import { createClientCredentialsHandler, createClientCredentialsRevocationHandler } from "./client-credentials.js";
import { createClientMetadataResolver, isClientIdentifierUrl } from "./client-metadata.js";
import { createClientStore } from "./client-store.js";
import { createDpopTokenHandler, createDpopVerifier, currentDpopKey, isKeyThumbprint } from "./dpop.js";
import { createLocalLoginHandler, resolveLoginMethods } from "./local-login.js";
import { createPendingSignIns } from "./pending-sign-ins.js";
import { isLocalHost } from "../../../utils/string-helpers.js";
import { loginTransactionKey, type AuthorizationRequest, type LoginTransaction } from "./sign-in.js";
import { createTokenStore } from "./token-store.js";
import type { OAuthProviderCoreOptions, OAuthProviderResult, ResolvedProvider } from "./types.js";
import { createUpstreamLogin } from "./upstream-login.js";
import { currentCaller, noteTooManyAttempts, TooManyAttemptsError } from "../caller.js";

// The types of the authorization server live in `./types.ts`; they are re-exported here so
// that the engine stays the one place the rest of `oauth/` imports them from.
export { LoginDeniedError } from "./types.js";
export type {
  AuthorizationServerOptions,
  ClientMetadataPolicy,
  LocalLoginConfig,
  OAuthProviderCoreOptions,
  OAuthProviderResult,
  OAuthProviderType,
  ProviderConnection,
  ProviderContext,
  ResolvedProvider,
  UpstreamEndpoints,
  UpstreamIdentity,
  UpstreamLogin,
  UpstreamLoginConfig,
} from "./types.js";

// ============================================================================
// Constants
// ============================================================================

const DEFAULT_PENDING_AUTH_TTL_MS = 10 * 60 * 1000; // 10 min
const DEFAULT_CODE_CONTEXT_TTL_MS = 5 * 60 * 1000; // 5 min
const DEFAULT_MAX_CLIENTS = 1000;
const DEFAULT_MAX_PENDING_AUTHS = 1000;
const DEFAULT_MAX_TOKENS = 5000;

/** Interval for proactive eviction of expired entries (1 minute). */
const EVICTION_INTERVAL_MS = 60_000;

// ============================================================================
// Core Implementation
// ============================================================================

/**
 * Creates this server's authorization server: login page, provider sign-in, credential
 * login, client credentials, and the token ledger behind them.
 *
 * Not exported from the package barrel — invoke via {@link createOAuthProvider}
 * in `./provider.ts`.
 *
 * @param serverCallbackUrl - Full callback URL, e.g. `http://localhost:8000/callback`
 * @param providers - Resolved upstream provider definitions (may be empty)
 * @param options - Timing, capacity, and hook options
 */
export function createOAuthProviderCore(
  serverCallbackUrl: string,
  providers: readonly ResolvedProvider[],
  options: OAuthProviderCoreOptions = {},
): OAuthProviderResult {
  const {
    pendingAuthTtlMs = DEFAULT_PENDING_AUTH_TTL_MS,
    codeContextTtlMs = DEFAULT_CODE_CONTEXT_TTL_MS,
    maxClients = DEFAULT_MAX_CLIENTS,
    maxPendingAuths = DEFAULT_MAX_PENDING_AUTHS,
    maxTokens = DEFAULT_MAX_TOKENS,
    upstreamLogin,
    localLogin,
    clientCredentials,
    renderLoginPage,
  } = options;
  const dpopEnabled = options.dpop === true;

  const loginPage: Required<LoginPageRenderer> = { ...defaultLoginPage, ...renderLoginPage };

  const loginMethods = resolveLoginMethods(localLogin);

  if (providers.length === 0 && loginMethods.length === 0 && !clientCredentials) {
    throw new Error("createOAuthProviderCore: at least one provider, a localLogin, or clientCredentials is required");
  }

  const logger = baseLogger.child({ component: "oauth-core" });

  // RFC 8707: this authorization server issues tokens for exactly one resource server — the
  // one it is mounted on. A token may only be requested for a resource on the same origin.
  // Loopback names are one and the same machine, so `localhost` and `127.0.0.1` on the same
  // port count as the same origin (a local client may use either to reach the server).
  const serverUrl = new URL(serverCallbackUrl);
  const isOwnResource = (resource: URL): boolean =>
    resource.origin === serverUrl.origin ||
    (resource.protocol === serverUrl.protocol &&
      resource.port === serverUrl.port &&
      isLocalHost(resource.hostname) &&
      isLocalHost(serverUrl.hostname));

  // This server's issuer identifier, for the handlers that are used without the HTTP layer
  // announcing it on the response (see OAUTH_ISSUER_LOCAL).
  const serverIssuer = serverCallbackUrl.slice(0, serverCallbackUrl.lastIndexOf("/callback"));

  // ── Clients ───────────────────────────────────────────────────────────────

  // Clients that identify themselves by URL. The one relaxation of "public addresses only"
  // the specification allows is for a server that itself runs on the loopback interface —
  // a development set-up — and it is not available to any other.
  const clientMetadata =
    options.clientMetadata === undefined || options.clientMetadata === false
      ? undefined
      : createClientMetadataResolver({
          ...(typeof options.clientMetadata === "object" ? options.clientMetadata : {}),
          allowLoopback: isLocalHost(serverUrl.hostname),
        });

  const clients = createClientStore({
    maxClients,
    clientMetadata,
    registeredClients: clientCredentials?.clients ?? [],
  });

  const selectableProviders: readonly SelectableProvider[] = providers.map((p) => ({
    name: p.name,
    displayName: p.displayName,
  }));

  // Ties a provider sign-in to the browser the login page was shown in. The page and the
  // provider leg each get a full pending-sign-in lifetime.
  const browser = createBrowserBinding({
    secure: serverUrl.protocol === "https:",
    maxAgeSeconds: Math.ceil((2 * pendingAuthTtlMs) / 1000),
  });

  // ── State ─────────────────────────────────────────────────────────────────

  // One code per sign-in, so the capacity for pending sign-ins bounds the codes as well.
  const codes = createAuthorizationCodes({ maxCodes: maxPendingAuths, ttlMs: codeContextTtlMs, isOwnResource });
  const signIns = createPendingSignIns({
    maxPending: maxPendingAuths,
    ttlMs: pendingAuthTtlMs,
    methods: loginMethods,
    providers: selectableProviders,
    loginPage,
    codes,
  });
  // Every token this server issues — and the only tokens it accepts.
  const tokenStore = createTokenStore({
    maxGrants: maxTokens,
    ...(options.accessTokenTtlMs !== undefined && { accessTokenTtlMs: options.accessTokenTtlMs }),
    ...(options.refreshTokenTtlMs !== undefined && { refreshTokenTtlMs: options.refreshTokenTtlMs }),
  });
  const upstream = createUpstreamLogin({
    providers,
    serverCallbackUrl,
    pendingTtlMs: pendingAuthTtlMs,
    maxPending: maxPendingAuths,
    loginPage,
    resolver: upstreamLogin,
    browser,
    signIns,
  });

  // ── Periodic Eviction ─────────────────────────────────────────────────────
  // Proactively removes expired entries between capacity-triggered evictions.
  // Prevents abandoned sign-ins (DoS via /authorize flooding) from consuming
  // memory until the capacity limit is reached.
  const evictionTimer = setInterval(() => {
    upstream.evictExpired();
    codes.evictExpired();
    signIns.evictExpired();
    tokenStore.evictExpired();
  }, EVICTION_INTERVAL_MS);
  evictionTimer.unref();

  // ── OAuthServerProvider ──────────────────────────────────────────────────────

  const provider: OAuthServerProvider = {
    get skipLocalPkceValidation(): boolean {
      return false;
    },

    clientsStore: clients.clientsStore,

    // ── Authorize ───────────────────────────────────────────────────────────────

    async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
      // @sdk-contract — res.req is set by Express before the SDK calls authorize()
      const req = (res as unknown as { req?: Request }).req;
      if (!req) throw new Error("authorize() called without an attached Express request (res.req undefined)");

      if (params.resource !== undefined && !isOwnResource(params.resource)) {
        throw new InvalidTargetError("resource does not identify this server");
      }
      if (providers.length === 0 && loginMethods.length === 0) {
        res.status(400).json({
          error: "invalid_request",
          error_description: "This server offers no interactive sign-in; use the client_credentials grant",
        });
        return;
      }

      // RFC 9449 §10: a client may name the DPoP key it will redeem the code with. The SDK
      // hands on the parameters it knows, so this one is read from the request itself.
      const requestParams = ((req.method === "POST" ? req.body : req.query) ?? {}) as Record<string, unknown>;
      const dpopKey = dpopEnabled ? requestParams["dpop_jkt"] : undefined;
      if (dpopKey !== undefined && !isKeyThumbprint(dpopKey)) {
        throw new InvalidRequestError("dpop_jkt must be the SHA-256 thumbprint of a JSON Web Key");
      }

      const request: AuthorizationRequest = {
        clientId: client.client_id,
        redirectUri: params.redirectUri,
        state: params.state ?? "",
        codeChallenge: params.codeChallenge,
        scopes: params.scopes ?? [],
        ...(params.resource !== undefined && { resource: params.resource }),
        ...(dpopKey !== undefined && { dpopKey }),
      };

      // The login page is always shown, even when a single provider is the only way in: it
      // names the client and where the person is sent back to, and continuing from it is
      // their consent to sign in for this client. Forwarding straight to the provider would
      // let any client that knows this server's URL ride on an existing provider session.
      const txn: LoginTransaction = {
        ...request,
        clientName: client.client_name,
        // Only a client this server identified by its document has a host that vouches for it.
        ...(clientMetadata &&
          isClientIdentifierUrl(client.client_id) && { clientIdHost: new URL(client.client_id).host }),
        authorizeUrl: req.originalUrl,
        ...(providers.length > 0 && { browserBinding: browser.bind(req, res) }),
        createdAt: Date.now(),
      };
      signIns.begin(loginTransactionKey(request), txn);
      res.type("html").send(signIns.page(txn, loginMethods[0]));
    },

    // ── PKCE Challenge ──────────────────────────────────────────────────────────

    async challengeForAuthorizationCode(
      client: OAuthClientInformationFull,
      authorizationCode: string,
    ): Promise<string> {
      return codes.challengeFor(client, authorizationCode);
    },

    // ── Token Exchange ──────────────────────────────────────────────────────────

    async exchangeAuthorizationCode(
      client: OAuthClientInformationFull,
      authorizationCode: string,
      _codeVerifier?: string,
      redirectUri?: string,
      resource?: URL,
    ): Promise<OAuthTokens> {
      const dpopKey = currentDpopKey();
      const ctx = codes.redeem(client, authorizationCode, { redirectUri, resource, dpopKey });

      logger.debug("Token exchange: signed in via %s (issued session tokens)", ctx.via);
      return tokenStore.createGrant({
        clientId: client.client_id,
        authInfo: ctx.authInfo,
        requestedScopes: ctx.scopes,
        resource: ctx.resource ?? resource,
        refreshable: true,
        revalidate: ctx.revalidate,
        ...(dpopKey !== undefined && { dpopKey, bindRefreshToken: isPublicClient(client) }),
      });
    },

    // ── Token Verification ──────────────────────────────────────────────────────

    async verifyAccessToken(token: string): Promise<AuthInfo> {
      // Only tokens this server issued are accepted. A token from an upstream provider says
      // who its holder is at the provider — not that this server was ever meant to honour it.
      const authInfo = tokenStore.verify(token);
      if (!authInfo) throw new InvalidTokenError("Token unknown or expired");
      return authInfo;
    },

    // ── Refresh Token ───────────────────────────────────────────────────────────

    async exchangeRefreshToken(
      client: OAuthClientInformationFull,
      refreshToken: string,
      scopes?: string[],
      resource?: URL,
    ): Promise<OAuthTokens> {
      if (resource !== undefined && !isOwnResource(resource)) {
        throw new InvalidTargetError("resource does not identify this server");
      }
      // A refresh token this server does not recognise has expired, was revoked, or predates
      // a restart. That is `invalid_grant`: the answer that makes a client drop its tokens
      // and sign in again.
      if (!tokenStore.ownsRefreshToken(refreshToken)) {
        throw new InvalidGrantError("Refresh token is invalid or has expired");
      }
      try {
        return await tokenStore.rotate(
          refreshToken,
          client.client_id,
          scopes,
          resource,
          currentDpopKey(),
          currentCaller(),
        );
      } catch (error) {
        // The service that re-checks the principal refuses for now: the client is told to come
        // back later (429, see tokenRequestScope); the refresh token stays usable.
        if (error instanceof TooManyAttemptsError) {
          noteTooManyAttempts(error);
          throw new TooManyRequestsError("Too many sign-in attempts — try again later");
        }
        throw error;
      }
    },

    // ── Revoke Token ────────────────────────────────────────────────────────────

    async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
      // RFC 7009 §2.2: a token this server does not know is not an error.
      tokenStore.revoke(request.token, client.client_id);
    },
  };

  const localLoginHandler: RequestHandler | undefined =
    loginMethods.length > 0 ? createLocalLoginHandler({ methods: loginMethods, signIns, loginPage }) : undefined;

  // ── Client Credentials Handler (POST /token, grant_type=client_credentials) ────

  const clientCredentialsHandler: RequestHandler | undefined = clientCredentials
    ? createClientCredentialsHandler({ config: clientCredentials, tokenStore, isOwnResource })
    : undefined;

  // A machine client revokes its token where it got it: the SDK's revocation handler only
  // knows the clients of the authorization-code flow, which are left to it.
  const clientCredentialsRevocationHandler: RequestHandler | undefined = clientCredentials
    ? createClientCredentialsRevocationHandler({
        config: clientCredentials,
        tokenStore,
        isInteractiveClient: async (clientId) => (await clients.clientsStore.getClient(clientId)) !== undefined,
      })
    : undefined;

  // ── Client authentication with a key, and tokens bound to one ─────────────────
  // There can always be a client with a key: one from the configuration, one that publishes
  // its keys in a metadata document, or one that registers with them.

  const clientAssertion = {
    handler: createClientAssertionHandler({ lookup: clients.keyedClient, issuer: serverIssuer }),
    signingAlgorithms: CLIENT_ASSERTION_ALGORITHMS,
  };

  const dpopVerifier = dpopEnabled ? createDpopVerifier() : undefined;
  const dpop = dpopVerifier && {
    verifier: dpopVerifier,
    tokenHandler: createDpopTokenHandler(dpopVerifier, serverIssuer),
  };

  const handlers = {
    provider,
    callbackHandler: upstream.callbackHandler,
    ...(upstream.startHandler && { upstreamLoginHandler: upstream.startHandler }),
    ...(localLoginHandler && { localLoginHandler }),
    ...(clientCredentialsHandler && { clientCredentialsHandler }),
    ...(clientCredentialsRevocationHandler && { clientCredentialsRevocationHandler }),
  };
  return {
    ...handlers,
    authOptions: {
      ...handlers,
      clientAssertion,
      ...(clientMetadata && { clientIdMetadataDocuments: true }),
      ...(dpop && { dpop }),
    },
    dispose: () => clearInterval(evictionTimer),
  };
}

// ============================================================================
// Module Helpers
// ============================================================================

/**
 * Whether a client has nothing to authenticate with at the token endpoint — neither a secret
 * nor a key. Whatever ties a token to such a client has to come from somewhere else.
 */
function isPublicClient(client: OAuthClientInformationFull): boolean {
  return client.client_secret === undefined && client.token_endpoint_auth_method !== "private_key_jwt";
}
