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
 * This module is the engine: the OAuth endpoints' behaviour, the pending sign-ins behind the
 * login page, the credential forms, and the authorization codes. Around it:
 *
 * - `./types.ts` — what consumers configure and receive
 * - `./provider.ts` — the public {@link createOAuthProvider} factory (presets, OIDC discovery)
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

import crypto from "node:crypto";
import type { Request, Response, RequestHandler } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthTokenRevocationRequest } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import {
  renderSelectionPage as defaultRenderSelectionPage,
  renderSuccessRedirectPage as defaultRenderSuccessRedirectPage,
} from "../login.js";
import type { LocalLoginForm, LoginMethodDescriptor, LoginPageRenderer, SelectableProvider } from "../login.js";
import { logger as baseLogger } from "../../../logger/index.js";
import { createBrowserBinding } from "./browser-binding.js";
import { CLIENT_ASSERTION_ALGORITHMS, createClientAssertionHandler, type KeyedClient } from "./client-assertion.js";
import { unverifiedRef } from "./client-auth.js";
import {
  createClientCredentialsHandler,
  createClientCredentialsRevocationHandler,
  type RegisteredClient,
} from "./client-credentials.js";
import { publicKeysOf } from "./client-keys.js";
import { createClientMetadataResolver, isClientIdentifierUrl } from "./client-metadata.js";
import { createDpopTokenHandler, createDpopVerifier, currentDpopKey, isKeyThumbprint } from "./dpop.js";
import {
  authorizationResponseIssuer,
  describeRedirectTarget,
  parseClientRedirectUri,
  returnsToDevice,
} from "./http.js";
import { isLocalHost } from "../../../utils/string-helpers.js";
import {
  auditLoginRejected,
  authorizationRequestOf,
  errorMessage,
  formValue,
  loginTransactionKey,
  type AuthorizationRequest,
  type LoginTransaction,
} from "./sign-in.js";
import { BoundedMap } from "./state.js";
import { createTokenStore, type RevalidatePrincipal } from "./token-store.js";
import type { LocalLoginConfig, OAuthProviderCoreOptions, OAuthProviderResult, ResolvedProvider } from "./types.js";
import { createUpstreamLogin, type PendingSignIns } from "./upstream-login.js";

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
// Logger
// ============================================================================

const LogMessages = {
  GET_CLIENT: "getClient: %s → %s",
  REGISTERED_CLIENT: "Registered client: %s",
  CLIENT_EVICTED: "Client store at capacity (%d) — evicted oldest client: %s",
} as const;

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

const DEFAULT_LOGIN_METHOD_ID = "password";

// ============================================================================
// Internal State Types
// ============================================================================

/** What an authorization code stands for: the request it answers and who signed in. */
interface CodeContext extends AuthorizationRequest {
  /** How the person signed in (login method id or provider name) — for logs. */
  readonly via: string;
  readonly createdAt: number;
  /** The principal established at sign-in. */
  readonly authInfo: AuthInfo;
  /** Re-validation hook of the way the person signed in. */
  readonly revalidate?: RevalidatePrincipal | undefined;
}

/** A configured local login method with its defaults applied. */
interface ResolvedLoginMethod extends LoginMethodDescriptor {
  readonly verify: LocalLoginConfig["verify"];
  readonly revalidate: RevalidatePrincipal | undefined;
}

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
  const dpopEnabled = options.dpop !== false;

  const loginPage: LoginPageRenderer = renderLoginPage ?? {
    renderSelectionPage: defaultRenderSelectionPage,
    renderSuccessRedirectPage: defaultRenderSuccessRedirectPage,
  };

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
    options.clientMetadata === false
      ? undefined
      : createClientMetadataResolver({
          ...(typeof options.clientMetadata === "object" ? options.clientMetadata : {}),
          allowLoopback: isLocalHost(serverUrl.hostname),
        });

  // Clients from the server's own configuration that authenticate with a key.
  const keyedRegisteredClients = new Map<string, RegisteredClient>();
  for (const client of clientCredentials?.clients ?? []) {
    if (client.publicKeys && client.publicKeys.length > 0) keyedRegisteredClients.set(client.id, client);
  }

  /** The keys a client authenticates with, wherever this server knows them from. */
  async function keyedClient(clientId: string): Promise<KeyedClient | undefined> {
    const registered = keyedRegisteredClients.get(clientId);
    if (registered) {
      const keys = registered.publicKeys ?? [];
      return { keys: async () => keys, required: registered.secret === undefined };
    }
    if (clientMetadata && isClientIdentifierUrl(clientId)) {
      const client = await clientMetadata.resolve(clientId);
      // A document that declares private_key_jwt commits its client to it: this server then
      // has to insist on the key (Client ID Metadata Document §8.2).
      if (client?.token_endpoint_auth_method !== "private_key_jwt") return undefined;
      return { keys: async (keyOptions) => (await clientMetadata.keys(clientId, keyOptions)) ?? [], required: true };
    }
    // A client that registered itself with its keys (see registerClient).
    const stored = clients.get(clientId);
    if (stored?.token_endpoint_auth_method !== "private_key_jwt" || stored.jwks === undefined) return undefined;
    const keys = publicKeysOf(stored.jwks);
    return { keys: async () => keys, required: true };
  }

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

  // ── State Maps ──────────────────────────────────────────────────────────────

  // codeContexts is bounded by the capacity for pending sign-ins (one code per sign-in)
  const codeContexts = new BoundedMap<string, CodeContext>(maxPendingAuths);
  // Pending sign-ins, keyed by what the login page's forms post back (see loginTransactionKey).
  const loginTransactions = new BoundedMap<string, LoginTransaction>(maxPendingAuths);
  // Every token this server issues — and the only tokens it accepts.
  const tokenStore = createTokenStore({
    maxGrants: maxTokens,
    ...(options.accessTokenTtlMs !== undefined && { accessTokenTtlMs: options.accessTokenTtlMs }),
    ...(options.refreshTokenTtlMs !== undefined && { refreshTokenTtlMs: options.refreshTokenTtlMs }),
  });
  const clients = new BoundedMap<string, OAuthClientInformationFull>(maxClients, (key) =>
    logger.warn(LogMessages.CLIENT_EVICTED, maxClients, key),
  );

  // ── Periodic Eviction ─────────────────────────────────────────────────────
  // Proactively removes expired entries between capacity-triggered evictions.
  // Prevents abandoned sign-ins (DoS via /authorize flooding) from consuming
  // memory until the capacity limit is reached.
  const evictionTimer = setInterval(() => {
    upstream.evictExpired();
    codeContexts.evictExpired(codeContextTtlMs, (e) => e.createdAt);
    loginTransactions.evictExpired(pendingAuthTtlMs, (e) => e.createdAt);
    tokenStore.evictExpired();
  }, EVICTION_INTERVAL_MS);
  evictionTimer.unref();

  // ── Shared Helpers ────────────────────────────────────────────────────────

  /**
   * Builds the context the login page renderer needs for a pending sign-in: the fields its
   * forms post back, who is asking, and the credential methods on offer (none when the
   * server only signs people in through providers).
   */
  function loginForm(txn: LoginTransaction, activeMethod: ResolvedLoginMethod | undefined): LocalLoginForm {
    return {
      displayName: activeMethod?.displayName ?? "",
      redirectUri: txn.redirectUri,
      state: txn.state,
      codeChallenge: txn.codeChallenge,
      methods: loginMethods.map(({ id, displayName, identifierLabel, secretLabel }) => ({
        id,
        displayName,
        identifierLabel,
        secretLabel,
      })),
      ...(activeMethod !== undefined && { activeMethod: activeMethod.id }),
      ...(txn.clientName !== undefined && { clientName: txn.clientName }),
      redirectHost: describeRedirectTarget(new URL(txn.redirectUri)),
      ...(txn.clientIdHost !== undefined && {
        clientIdHost: txn.clientIdHost,
        // The document vouches for the name — not for whichever application on this
        // device is listening on the address the sign-in returns to.
        localRedirect: returnsToDevice(new URL(txn.redirectUri)),
      }),
    };
  }

  /** The pending sign-in a login-page form belongs to, or `undefined` when unknown or expired. */
  function pendingTransaction(key: string): LoginTransaction | undefined {
    const txn = loginTransactions.get(key);
    if (!txn) return undefined;
    if (Date.now() - txn.createdAt > pendingAuthTtlMs) {
      loginTransactions.delete(key);
      return undefined;
    }
    return txn;
  }

  /**
   * Holds the redeeming client to the authorization request the code was issued for
   * (RFC 6749 §4.1.3): same client, and — when it repeats them — the same redirect URI and
   * resource.
   */
  function assertCodeBoundTo(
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

  /** Issues this server's authorization code for a completed sign-in and returns the client redirect. */
  function issueAuthorizationCode(
    request: AuthorizationRequest,
    redirectUrl: URL,
    via: string,
    authInfo: AuthInfo,
    revalidate: RevalidatePrincipal | undefined,
    res: Response,
  ): string {
    const code = crypto.randomUUID();
    codeContexts.set(code, {
      ...authorizationRequestOf(request),
      via,
      createdAt: Date.now(),
      authInfo,
      revalidate,
    });
    return authorizationResponseUrl(redirectUrl, code, request.state, res);
  }

  // ── Sign-in through a provider ────────────────────────────────────────────
  // It works on the same pending sign-ins as the credential forms: it may look one up,
  // show its login page again, and complete it — which issues this server's own code.

  const signIns: PendingSignIns = {
    pending: pendingTransaction,
    extend: (key, txn) => loginTransactions.set(key, { ...txn, createdAt: Date.now() }),
    page: (txn, message) =>
      loginPage.renderSelectionPage(txn.authorizeUrl, selectableProviders, loginForm(txn, undefined), message),
    complete: (key, request, redirectUrl, via, authInfo, revalidate, res) => {
      loginTransactions.delete(key);
      return issueAuthorizationCode(request, redirectUrl, via, authInfo, revalidate, res);
    },
  };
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

  // ── OAuthServerProvider ──────────────────────────────────────────────────────

  const provider: OAuthServerProvider = {
    get skipLocalPkceValidation(): boolean {
      return false;
    },

    // ── Client Store ────────────────────────────────────────────────────────────

    clientsStore: {
      getClient: async (id: string) => {
        // Where metadata documents are accepted, an https URL as client_id means "my
        // metadata is published there" and nothing else: such a client is never looked up
        // among the registered ones. Where they are not, a URL is an identifier like any other.
        const client = clientMetadata && isClientIdentifierUrl(id) ? await clientMetadata.resolve(id) : clients.get(id);
        logger.debug(LogMessages.GET_CLIENT, id, client ? "found" : "not found");
        return client;
      },

      registerClient: async (clientInfo: OAuthClientInformationFull): Promise<OAuthClientInformationFull> => {
        // …and nobody can register under such an identifier: what a client at that URL is
        // may only be said by the document published there.
        if (clientMetadata && isClientIdentifierUrl(clientInfo.client_id)) {
          throw new InvalidClientMetadataError("A URL cannot be registered as client_id");
        }
        const client = asRegisteredClient(clientInfo);
        clients.set(client.client_id, client);
        logger.debug(LogMessages.REGISTERED_CLIENT, client.client_id);
        return client;
      },
    },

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
      loginTransactions.set(loginTransactionKey(request), txn);
      res
        .type("html")
        .send(loginPage.renderSelectionPage(req.originalUrl, selectableProviders, loginForm(txn, loginMethods[0])));
    },

    // ── PKCE Challenge ──────────────────────────────────────────────────────────

    async challengeForAuthorizationCode(
      client: OAuthClientInformationFull,
      authorizationCode: string,
    ): Promise<string> {
      const ctx = codeContexts.get(authorizationCode);
      if (!ctx) throw new InvalidGrantError("Authorization code invalid or expired");
      // TTL check mirrors exchangeAuthorizationCode — but does NOT delete here.
      // The SDK calls challengeForAuthorizationCode first (PKCE), then exchangeAuthorizationCode
      // (deletion). Rejecting early gives a consistent error before PKCE verification runs.
      if (Date.now() - ctx.createdAt > codeContextTtlMs) {
        throw new InvalidGrantError("Authorization code expired");
      }
      assertCodeBoundTo(ctx, client);
      return ctx.codeChallenge;
    },

    // ── Token Exchange ──────────────────────────────────────────────────────────

    async exchangeAuthorizationCode(
      client: OAuthClientInformationFull,
      authorizationCode: string,
      _codeVerifier?: string,
      redirectUri?: string,
      resource?: URL,
    ): Promise<OAuthTokens> {
      const ctx = codeContexts.get(authorizationCode);
      if (!ctx) throw new InvalidGrantError("Authorization code invalid or expired");
      if (Date.now() - ctx.createdAt > codeContextTtlMs) {
        codeContexts.delete(authorizationCode);
        throw new InvalidGrantError("Authorization code expired");
      }
      // Checked before the code is consumed: a client the code was not issued to must not be
      // able to burn it for the legitimate one.
      assertCodeBoundTo(ctx, client, redirectUri, resource);
      // RFC 9449 §10: a code requested for a DPoP key is redeemed with a proof of that key.
      const dpopKey = currentDpopKey();
      if (ctx.dpopKey !== undefined && ctx.dpopKey !== dpopKey) {
        throw new InvalidGrantError("Authorization code is bound to a DPoP key that this request did not prove");
      }
      codeContexts.delete(authorizationCode);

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
      return tokenStore.rotate(refreshToken, client.client_id, scopes, resource, currentDpopKey());
    },

    // ── Revoke Token ────────────────────────────────────────────────────────────

    async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
      // RFC 7009 §2.2: a token this server does not know is not an error.
      tokenStore.revoke(request.token, client.client_id);
    },
  };

  // ── Local Login Handler (POST /authorize/local) ───────────────────────────────
  // Verifies an identifier/secret pair via the selected login method and mints an
  // authorization code carrying the resulting AuthInfo. The client then exchanges it at
  // /token exactly like any other code (PKCE still enforced via challengeForAuthorizationCode).

  const localLoginHandler: RequestHandler | undefined =
    loginMethods.length > 0
      ? async (req: Request, res: Response): Promise<void> => {
          // The page a successful login answers with carries the authorization code.
          res.setHeader("Cache-Control", "no-store");
          const body = (req.body ?? {}) as Record<string, unknown>;
          const username = formValue(body["username"]);
          const password = formValue(body["password"]);
          const redirectUri = formValue(body["redirect_uri"]);
          const state = formValue(body["state"]) ?? "";
          const codeChallenge = formValue(body["code_challenge"]) ?? "";

          if (!redirectUri) {
            res.status(400).send("Missing redirect URI");
            return;
          }
          const redirectUrl = parseClientRedirectUri(redirectUri);
          if (!redirectUrl) {
            res.status(400).send("Invalid redirect URI");
            return;
          }
          // PKCE is mandatory. A legitimate login form always carries the SDK-validated
          // code_challenge from the original /authorize request; an empty value only reaches
          // here on a malformed/hand-crafted POST. Reject it explicitly rather than storing
          // an empty challenge and relying solely on the SDK's /token handler to catch it.
          if (!codeChallenge) {
            res.status(400).send("Missing PKCE code challenge");
            return;
          }

          // The form only round-trips these values; the authorization request itself is the one
          // recorded at /authorize, where the SDK validated the client and its redirect URI. A
          // POST that matches no pending request did not come from a login page this server
          // rendered, so its client, redirect URI and PKCE challenge are not to be trusted.
          const txnKey = loginTransactionKey({ redirectUri, state, codeChallenge });
          const txn = pendingTransaction(txnKey);
          if (!txn) {
            logger.warn("Local login rejected: no pending authorization request matches the submitted form");
            res.status(400).send("This sign-in request is unknown or has expired. Start again from your MCP client.");
            return;
          }

          // Forms rendered before login methods existed post no `method` — they mean the first one.
          const methodId = formValue(body["method"]);
          const method = methodId === undefined ? loginMethods[0] : loginMethods.find((m) => m.id === methodId);
          if (!method) {
            res.status(400).send("Unknown login method");
            return;
          }

          const reRender = (status: number, error: string): void => {
            res
              .status(status)
              .type("html")
              .send(
                loginPage.renderSelectionPage(txn.authorizeUrl, selectableProviders, loginForm(txn, method), error),
              );
          };

          const identifierName = inSentence(method.identifierLabel);
          const secretName = inSentence(method.secretLabel);

          if (!username || !password) {
            reRender(400, `Enter both ${identifierName} and ${secretName}.`);
            return;
          }

          let authInfo: AuthInfo | null;
          try {
            authInfo = await method.verify(username, password);
          } catch (err) {
            logger.error("Local login verification error: %s", errorMessage(err));
            auditLoginRejected({ method: method.id, client: txn.clientId, reason: "error" }, "failure");
            reRender(500, "Login is temporarily unavailable. Please try again.");
            return;
          }

          if (!authInfo) {
            logger.debug("Local login rejected (method=%s)", method.id);
            // The identifier is whatever was typed into the field — possibly a secret in the
            // wrong place — so the trail carries a digest that still tells repeated attempts
            // on one account apart.
            auditLoginRejected({
              method: method.id,
              client: txn.clientId,
              identifier: unverifiedRef(username),
              reason: "invalid_credentials",
            });
            // 403, not 401: the credentials were presented and are not accepted — "the client
            // may repeat the request with new or different credentials" (RFC 9110 §15.5.4).
            // 401 belongs to HTTP authentication and has to carry a challenge (§15.5.2),
            // which a login form has none of. A refused provider sign-in answers the same way.
            reRender(403, `Invalid ${identifierName} or ${secretName}.`);
            return;
          }

          // One login per authorization request.
          loginTransactions.delete(txnKey);

          logger.debug("Local login accepted (method=%s); redirecting to client", method.id);
          const target = issueAuthorizationCode(txn, redirectUrl, method.id, authInfo, method.revalidate, res);
          res.status(200).type("html").send(loginPage.renderSuccessRedirectPage(target));
        }
      : undefined;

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
        isInteractiveClient: async (clientId) => (await provider.clientsStore.getClient(clientId)) !== undefined,
      })
    : undefined;

  // ── Client authentication with a key, and tokens bound to one ─────────────────
  // There can always be a client with a key: one from the configuration, one that publishes
  // its keys in a metadata document, or one that registers with them.

  const clientAssertion = {
    handler: createClientAssertionHandler({ lookup: keyedClient, issuer: serverIssuer }),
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

/** Applies defaults to the configured local login method(s) and rejects duplicate ids. */
function resolveLoginMethods(
  config: LocalLoginConfig | readonly LocalLoginConfig[] | undefined,
): readonly ResolvedLoginMethod[] {
  if (!config) return [];
  const configs: readonly LocalLoginConfig[] = Array.isArray(config) ? config : [config];

  const seen = new Set<string>();
  return configs.map((method) => {
    const id = method.id ?? DEFAULT_LOGIN_METHOD_ID;
    if (seen.has(id)) {
      throw new Error(`createOAuthProviderCore: duplicate localLogin id '${id}' — login method ids must be unique`);
    }
    seen.add(id);
    return {
      id,
      displayName: method.displayName ?? "Username & password",
      identifierLabel: method.identifierLabel ?? "Username",
      secretLabel: method.secretLabel ?? "Password",
      verify: method.verify,
      revalidate: method.revalidate,
    };
  });
}

/**
 * What is kept of a client that registers itself.
 *
 * A client that registers with `private_key_jwt` authenticates with its key and nothing
 * else. Its keys have to come with the registration, and the secret the SDK's registration
 * handler mints for every client that is not public is taken out again: a secret nobody
 * asked for would be a second, weaker way to be that client.
 *
 * @throws {InvalidClientMetadataError} when such a client sends no usable keys
 */
function asRegisteredClient(clientInfo: OAuthClientInformationFull): OAuthClientInformationFull {
  if (clientInfo.token_endpoint_auth_method !== "private_key_jwt") return clientInfo;
  if (clientInfo.jwks === undefined) {
    throw new InvalidClientMetadataError(
      "A client that registers with private_key_jwt has to send its public keys as jwks" +
        (clientInfo.jwks_uri === undefined
          ? ""
          : " — jwks_uri is read only for clients that identify themselves by URL"),
    );
  }
  try {
    publicKeysOf(clientInfo.jwks);
  } catch (error) {
    throw new InvalidClientMetadataError(`jwks cannot be used: ${errorMessage(error)}`);
  }
  const { client_secret: _secret, client_secret_expires_at: _expiry, ...keyed } = clientInfo;
  return keyed;
}

/**
 * Whether a client has nothing to authenticate with at the token endpoint — neither a secret
 * nor a key. Whatever ties a token to such a client has to come from somewhere else.
 */
function isPublicClient(client: OAuthClientInformationFull): boolean {
  return client.client_secret === undefined && client.token_endpoint_auth_method !== "private_key_jwt";
}

/**
 * A field label as it reads mid-sentence: "Username" → "username", while a label that opens
 * with an acronym ("API key") keeps its capitals.
 */
function inSentence(label: string): string {
  return /^[A-Z]{2,}/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1);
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
