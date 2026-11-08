/**
 * Types of the authorization server: what consumers configure and receive, and what a
 * configured upstream provider looks like to the engine.
 *
 * Kept apart from the engine (`./core.ts`) and from the sign-in through a provider
 * (`./upstream-login.ts`) so that both can share them without depending on each other.
 *
 * @module server/auth/oauth/types
 */

import type { RequestHandler } from "express";
import type { OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { LoginPageRenderer } from "../login.js";
import type { AuthOptions } from "../types.js";
import type { ClientCredentialsConfig } from "./client-credentials.js";
import type { ClientMetadataOptions } from "./client-metadata.js";
import type { IdTokenVerifier, TokenEndpointAuthMethod } from "./oidc-client.js";
import type { RevalidatePrincipal } from "./token-store.js";
import type { CallerInfo } from "../caller.js";

/** Built-in provider type token. `oauth2` is the explicit-endpoint escape hatch. */
export type OAuthProviderType = "github" | "google" | "oidc" | "oauth2";

/**
 * Identifies which upstream provider a sign-in went through.
 * - `type` — stable preset token; switch on this in {@link UpstreamLoginConfig.resolve}.
 * - `name` — unique routing key (the `provider` value of the login page's forms).
 * - `issuer` — present for OIDC-derived providers (`google` | `oidc`).
 */
export interface ProviderContext {
  readonly type: OAuthProviderType;
  readonly name: string;
  readonly issuer?: string | undefined;
}

/** Upstream provider endpoint URLs. */
export interface UpstreamEndpoints {
  /** Authorization endpoint (the person is redirected here) */
  readonly authorizationUrl: string;

  /** Token endpoint (authorization code → tokens) */
  readonly tokenUrl: string;

  /**
   * UserInfo / profile endpoint. Required for providers without ID tokens (`github`,
   * `oauth2`) — it is the only statement about who signed in. For OIDC providers it
   * completes the ID token's claims.
   */
  readonly userinfoUrl?: string | undefined;
}

/** The person a provider says signed in, as read from its claims by a preset. */
export interface UpstreamIdentity {
  /** The provider's stable identifier for the person (`sub`). Unique per provider only. */
  readonly subject: string;
  readonly username?: string | undefined;
  readonly displayName?: string | undefined;
  readonly email?: string | undefined;
}

/**
 * What a completed sign-in at an upstream provider established — the input for the
 * consumer's decision who this is on this server ({@link UpstreamLoginConfig.resolve}).
 */
export interface UpstreamLogin {
  /** The provider the person signed in at. */
  readonly provider: ProviderContext;
  /**
   * Claims about the person. For OIDC providers: the claims of the validated ID token,
   * completed from UserInfo where the token leaves them out. For providers without ID
   * tokens: the profile the provider returned for the access token it just issued.
   */
  readonly claims: Readonly<Record<string, unknown>>;
  /**
   * The validated ID token (OIDC providers only). It is issued to this server's client id.
   * A consumer whose backend accepts it — e.g. through an RFC 8693 token exchange — presents
   * it there to obtain a credential for the same person. It must not be handed to the MCP
   * client, logged, or kept longer than that exchange takes.
   */
  readonly idToken?: string | undefined;
}

/**
 * Refuses a sign-in with a message for the person who tried — shown on the login page.
 * Throw it from {@link UpstreamLoginConfig.resolve} when the reason is theirs to act on
 * ("your account is not linked yet"); return `null` for a plain refusal.
 */
export class LoginDeniedError extends Error {
  /** @param message - Shown to the person as written; must not contain internals. */
  constructor(message: string) {
    super(message);
    this.name = "LoginDeniedError";
  }
}

/** Decides who a person signed in through a provider is on this server. */
export interface UpstreamLoginConfig {
  /**
   * Resolve the principal for a completed provider sign-in. Return its {@link AuthInfo}
   * (`scopes` = the scopes it is entitled to; the optional `expiresAt` in epoch seconds caps
   * the session), or `null` to refuse. Throw {@link LoginDeniedError} to refuse with a
   * message for the person, or {@link TooManyAttemptsError} when the service that decides
   * refuses further attempts for now (the person is told when to try again); any other error
   * is treated as a server error.
   *
   * `caller` is the browser's client — pass its address on to that service, so that it
   * limits each caller rather than this server.
   */
  readonly resolve: (login: UpstreamLogin, caller: CallerInfo) => Promise<AuthInfo | null>;
  /**
   * Re-validates the session's principal whenever its refresh token is used. Resolve the
   * current {@link AuthInfo}, or `null` once the principal is no longer valid — the session
   * then ends. Omit to keep the sign-in-time principal until the session expires.
   */
  readonly revalidate?: RevalidatePrincipal | undefined;
}

/**
 * Local credential login — an alternative to a provider on the same unified login page.
 * The MCP server verifies an identifier/secret pair against its own downstream service and
 * issues a session through the same code/token machinery, so a local login yields an
 * identically-isolated session.
 *
 * Several methods can be offered side by side (e.g. username/password and API key/secret)
 * by passing an array; each needs a distinct {@link LocalLoginConfig.id}.
 */
export interface LocalLoginConfig {
  /**
   * Stable identifier of this login method, posted back as the `method` form field.
   * Must be unique among the configured methods. Defaults to `"password"`.
   */
  readonly id?: string | undefined;
  /** Label for this method on the login page. Defaults to "Username & password". */
  readonly displayName?: string | undefined;
  /** Label of the identifier field. Defaults to "Username". */
  readonly identifierLabel?: string | undefined;
  /** Label of the secret field. Defaults to "Password". */
  readonly secretLabel?: string | undefined;
  /**
   * Verify credentials. Resolve {@link AuthInfo} for the authenticated user, or `null` to
   * reject (invalid credentials). Throw {@link TooManyAttemptsError} when the service that
   * checks them refuses further attempts for now — the page then says when to try again;
   * anything else thrown is treated as a server error.
   *
   * `caller` is who submitted the form — pass its address on to that service, so that it
   * limits each caller rather than this server.
   *
   * `AuthInfo.scopes` are the scopes the user is entitled to; the optional
   * `AuthInfo.expiresAt` (epoch seconds) caps the lifetime of the resulting session.
   */
  readonly verify: (username: string, password: string, caller: CallerInfo) => Promise<AuthInfo | null>;
  /**
   * Re-validates the session's principal whenever its refresh token is used. Resolve the
   * current {@link AuthInfo}, or `null` once the user or credential is no longer valid —
   * the session then ends. Omit to keep the login-time principal until the session expires.
   */
  readonly revalidate?: RevalidatePrincipal | undefined;
}

/**
 * What an authorization server built by {@link createOAuthProvider} contributes to
 * `AuthOptions`: the provider, its route handlers, and what it supports beyond the SDK's
 * handlers (client authentication with a key, client metadata documents, DPoP).
 */
export type AuthorizationServerOptions = Pick<
  AuthOptions,
  | "provider"
  | "callbackHandler"
  | "upstreamLoginHandler"
  | "localLoginHandler"
  | "clientCredentialsHandler"
  | "clientCredentialsRevocationHandler"
  | "clientAssertion"
  | "clientIdMetadataDocuments"
  | "dpop"
>;

/**
 * Result of {@link createOAuthProvider}.
 *
 * Spread {@link OAuthProviderResult.authOptions} into `AuthOptions`:
 * ```typescript
 * const oauth = await createOAuthProvider(…);
 * createServer({ auth: { ...oauth.authOptions, issuerUrl: new URL(serverUrl) } });
 * ```
 */
export interface OAuthProviderResult {
  /**
   * Everything this authorization server contributes to `AuthOptions`, in one piece. Passing
   * the handlers below one by one works as well, but leaves out what has no handler of its
   * own — and what later versions add.
   */
  readonly authOptions: AuthorizationServerOptions;

  /** OAuthServerProvider for the framework's auth pipeline */
  readonly provider: OAuthServerProvider;

  /** Express handler for `GET /callback` — where providers send the person back to */
  readonly callbackHandler: RequestHandler;

  /**
   * Express handler for `POST /authorize/upstream` — present only when providers are
   * configured. Starts the sign-in at the provider the person picked on the login page.
   */
  readonly upstreamLoginHandler?: RequestHandler;

  /**
   * Express handler for `POST /authorize/local` — present only when `localLogin` is
   * configured. Verifies username/password and mints an authorization code.
   */
  readonly localLoginHandler?: RequestHandler;

  /**
   * Express handler for the `client_credentials` grant on `POST /token` — present only
   * when `clientCredentials` is configured. Pass it to `AuthOptions.clientCredentialsHandler`.
   */
  readonly clientCredentialsHandler?: RequestHandler;

  /**
   * Express handler for the revocation of `client_credentials` tokens on `POST /revoke` —
   * present only when `clientCredentials` is configured. Pass it to
   * `AuthOptions.clientCredentialsRevocationHandler`.
   */
  readonly clientCredentialsRevocationHandler?: RequestHandler;

  /** Release eviction timers. Call during server shutdown. */
  readonly dispose?: () => void;
}

/**
 * What this server needs to talk to a provider right now: its endpoints and, for providers
 * that issue ID tokens, how to validate them. For OIDC providers this comes from the
 * provider's discovery document — see {@link ResolvedProvider.connect}.
 */
export interface ProviderConnection {
  /** Provider identity passed to the consumer (type, routing name, issuer as the provider states it). */
  readonly ctx: ProviderContext;
  readonly endpoints: UpstreamEndpoints;
  readonly tokenEndpointAuth: TokenEndpointAuthMethod;
  /** Whether a PKCE challenge is sent (always, unless the provider states it lacks S256). */
  readonly pkce: boolean;
  /** Present for providers that issue ID tokens: how to validate them. */
  readonly oidc?:
    | {
        /** Issuer identifier exactly as the provider states it. */
        readonly issuer: string;
        /**
         * What the provider may name itself in an authorization response (RFC 9207): its
         * issuer — and, when browsers reach it under another address than this server does,
         * the same issuer as seen from there.
         */
        readonly responseIssuers: readonly string[];
        readonly idTokens: IdTokenVerifier;
        /** Whether the provider announces `iss` in authorization responses (RFC 9207). */
        readonly issParameterSupported: boolean;
      }
    | undefined;
}

/**
 * A configured upstream provider. Produced by `./provider.ts` and consumed by
 * {@link createOAuthProviderCore}. Not exported from the package barrel.
 */
export interface ResolvedProvider {
  readonly type: OAuthProviderType;
  /** Unique routing key (the `provider` value of the login page's forms). */
  readonly name: string;
  /** Human-readable label for the login page. */
  readonly displayName: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Scopes requested from the provider. */
  readonly scopes: readonly string[];
  readonly tokenRequestContentType: "form" | "json";
  readonly upstreamAuthorizeParams?: Readonly<Record<string, string>> | undefined;
  /** MCP scopes the default identity is granted (no consumer `resolve`). */
  readonly grantedScopes: readonly string[];
  /** Reads who signed in from the provider's claims; absent for `oauth2` providers. */
  readonly describe?: ((claims: Readonly<Record<string, unknown>>) => UpstreamIdentity | undefined) | undefined;
  /**
   * Resolves the provider's endpoints and keys. Called when a sign-in needs them — not at
   * start-up — so a provider that is not up yet (it often starts alongside this server)
   * neither delays nor breaks the start, and works as soon as it is there. The result is
   * cached by the implementation for as long as the provider's discovery document is.
   *
   * @throws When the provider cannot be reached or its configuration is unusable
   */
  readonly connect: () => Promise<ProviderConnection>;
}

/**
 * How this server deals with clients that identify themselves by URL (Client ID Metadata
 * Documents): which hosts it accepts them from, and how many it remembers. Whether documents
 * may be fetched from the loopback interface is not a choice — only a server that itself
 * runs there does.
 */
export type ClientMetadataPolicy = Omit<ClientMetadataOptions, "allowLoopback">;

/**
 * Timing, capacity, and hook options for {@link createOAuthProviderCore}.
 * Not exported from the package barrel.
 */
export interface OAuthProviderCoreOptions {
  readonly pendingAuthTtlMs?: number;
  readonly codeContextTtlMs?: number;
  readonly maxClients?: number;
  readonly maxPendingAuths?: number;
  /** Maximum number of live sessions (grants); the oldest is evicted past this cap. */
  readonly maxTokens?: number;
  /** Decides who a person signed in through a provider is. Defaults to the provider's subject. */
  readonly upstreamLogin?: UpstreamLoginConfig;
  /** Local credential login(s) offered alongside providers on the unified login page. */
  readonly localLogin?: LocalLoginConfig | readonly LocalLoginConfig[];
  /** Enables the `client_credentials` grant for machine clients. */
  readonly clientCredentials?: ClientCredentialsConfig;
  /** Clients that identify themselves by URL (see {@link ClientMetadataPolicy}). @default false */
  readonly clientMetadata?: boolean | ClientMetadataPolicy;
  /** Tokens bound to a key of the client (DPoP, RFC 9449), for clients that ask for it. @default false */
  readonly dpop?: boolean;
  /** Lifetime of server-issued access tokens in ms. @default 3600000 (1 hour) */
  readonly accessTokenTtlMs?: number;
  /** Lifetime of server-issued refresh tokens in ms. @default 2592000000 (30 days) */
  readonly refreshTokenTtlMs?: number;
  /**
   * Custom login page renderer. Defaults to the framework's generic page.
   * Pass an application-specific renderer (e.g. with product branding) here.
   */
  readonly renderLoginPage?: LoginPageRenderer;
}
