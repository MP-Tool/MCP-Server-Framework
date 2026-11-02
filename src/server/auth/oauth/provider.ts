/**
 * OAuth Provider Factory — the single public entry point.
 *
 * {@link createOAuthProvider} builds this server's authorization server: the login page,
 * the ways to sign in, and the token endpoint. It accepts zero or more upstream provider
 * configs — identity providers a person can sign in through. Built-in providers (`github`,
 * `google`, `oidc`) are resolved via {@link OAUTH_PRESETS}; `oauth2` is the explicit-endpoint
 * escape hatch. OIDC/Google endpoints and signing keys are auto-discovered. All configs are
 * resolved into {@link ResolvedProvider} objects and handed to the protocol engine
 * {@link createOAuthProviderCore} in `./core.ts`.
 *
 * A provider only tells this server who signed in. The tokens clients hold are always this
 * server's own.
 *
 * @example a single OIDC provider — everyone who can sign in there gets the granted scopes
 * ```typescript
 * const oauth = await createOAuthProvider(
 *   { type: 'oidc', issuer: 'https://auth.example.com', clientId, clientSecret, grantedScopes: ['read'] },
 *   { serverUrl: 'http://localhost:8000' },
 * );
 * ```
 *
 * @example deciding who a signed-in person is against your own backend
 * ```typescript
 * const oauth = await createOAuthProvider(providers, {
 *   serverUrl: 'http://localhost:8000',
 *   upstreamLogin: {
 *     resolve: async ({ provider, claims, idToken }) => {
 *       const user = await backend.findUser(provider.issuer, claims.sub);
 *       if (!user) throw new LoginDeniedError('Your account has not been set up here yet.');
 *       return { token: '', clientId: user.id, scopes: user.scopes };
 *     },
 *   },
 * });
 * ```
 *
 * @module server/auth/oauth/provider
 */

import { createOAuthProviderCore } from "./core.js";
import type {
  ClientMetadataPolicy,
  LocalLoginConfig,
  OAuthProviderCoreOptions,
  OAuthProviderResult,
  ProviderConnection,
  ResolvedProvider,
  UpstreamEndpoints,
  UpstreamLoginConfig,
} from "./core.js";
import type { LoginPageRenderer } from "../login.js";
import type { ClientCredentialsConfig } from "./client-credentials.js";
import { OAUTH_PRESETS } from "./presets.js";
import { resolveOidcProvider, validateProviderAddress, type DiscoveredOidcProvider } from "./discovery.js";
import { createIdTokenVerifier, selectTokenEndpointAuth } from "./oidc-client.js";
import { withOrigin } from "./http.js";
import { stripTrailingSlashes } from "../../../utils/string-helpers.js";
import { logger as baseLogger } from "../../../logger/index.js";
import { errorMessage } from "../../../utils/error-helpers.js";

// Re-export the public engine types so consumers import everything from the factory module.
export { LoginDeniedError } from "./core.js";
export type {
  AuthorizationServerOptions,
  ClientMetadataPolicy,
  OAuthProviderType,
  ProviderContext,
  OAuthProviderResult,
  UpstreamEndpoints,
  UpstreamIdentity,
  UpstreamLogin,
  UpstreamLoginConfig,
  LocalLoginConfig,
} from "./core.js";
export type { LoginPageRenderer, SelectableProvider, LocalLoginForm, LoginMethodDescriptor } from "../login.js";
export type { ClientCredentialsConfig, ClientCredentialsRequest, RegisteredClient } from "./client-credentials.js";
export type { RevalidatePrincipal } from "./token-store.js";

const logger = baseLogger.child({ component: "oauth-provider" });

// ============================================================================
// Public Config Types
// ============================================================================

/** Fields common to every provider config. */
interface OAuthProviderConfigBase {
  /** Client ID registered with the upstream provider. */
  readonly clientId: string;
  /** Client secret registered with the upstream provider. */
  readonly clientSecret: string;
  /** Override the default scopes requested from the upstream provider. */
  readonly scopes?: readonly string[];
  /** Display name shown on the login page. Defaults to the preset's display name. */
  readonly displayName?: string;
  /**
   * MCP scopes everyone who signs in through this provider is granted, when no
   * `upstreamLogin.resolve` decides it. Defaults to none.
   */
  readonly grantedScopes?: readonly string[];
}

/** Fields of the preset-backed providers. */
interface PresetProviderConfigBase extends OAuthProviderConfigBase {
  /**
   * Routing key of this provider: the `provider` value of its login-page form and the
   * namespace of its users' default principal ids. Defaults to the provider type (`github`,
   * `google`) or, for `oidc`, to `oidc:<issuer>`. Needed to tell two providers of one type apart.
   */
  readonly name?: string;
}

/** GitHub OAuth (known endpoints, JSON token endpoint). */
export interface GithubProviderConfig extends PresetProviderConfigBase {
  readonly type: "github";
}

/** Google OIDC (auto-discovery; issuer defaults to `https://accounts.google.com`). */
export interface GoogleProviderConfig extends PresetProviderConfigBase {
  readonly type: "google";
  /** Override the Google issuer. */
  readonly issuer?: string;
}

/** Generic OIDC provider with automatic endpoint discovery. */
export interface OidcProviderConfig extends PresetProviderConfigBase {
  readonly type: "oidc";
  /** OIDC issuer URL — discovery document is fetched from `{issuer}/.well-known/openid-configuration`. */
  readonly issuer: string;
  /**
   * Address under which a person's browser reaches the provider, when that is not the
   * address this server reaches it at (`issuer`) — typical when both run in one container
   * network and the provider is published to the outside under another name. Scheme, host
   * and port only, e.g. `https://sso.example.com`.
   *
   * Only where the browser is sent is affected. The server keeps talking to the provider at
   * `issuer`, and the provider's tokens are validated against the issuer it states there.
   */
  readonly redirectHost?: string;
}

/**
 * Explicit-endpoint provider — the escape hatch for an OAuth2 server that is not OIDC
 * (no discovery document, no ID tokens). You provide the endpoints, including the profile
 * endpoint that says who signed in, and decide what its answer means in
 * `upstreamLogin.resolve`.
 */
export interface OAuth2ProviderConfig extends OAuthProviderConfigBase {
  readonly type: "oauth2";
  /** Unique routing key (the `provider` value of its login-page form). Required — there is no preset to derive it. */
  readonly name: string;
  /** Upstream endpoint URLs. `userinfoUrl` is required: it is how the person is identified. */
  readonly endpoints: UpstreamEndpoints & { readonly userinfoUrl: string };
  /**
   * Content type for the token request.
   * @default 'form'
   */
  readonly tokenRequestContentType?: "form" | "json";
  /**
   * Extra query parameters for the upstream authorization URL. `client_id`, `redirect_uri`,
   * `state`, `scope` and the PKCE parameters are set automatically and take precedence.
   */
  readonly upstreamAuthorizeParams?: Readonly<Record<string, string>>;
}

/** Discriminated union of all provider configurations accepted by {@link createOAuthProvider}. */
export type OAuthProviderConfig =
  | GithubProviderConfig
  | GoogleProviderConfig
  | OidcProviderConfig
  | OAuth2ProviderConfig;

/** A preset-backed config (everything except the explicit-endpoint `oauth2`). */
type PresetProviderConfig = GithubProviderConfig | GoogleProviderConfig | OidcProviderConfig;

/** Options for {@link createOAuthProvider}. */
export interface CreateOAuthProviderOptions {
  /** MCP server base URL (e.g. `http://localhost:8000`). `/callback` is appended internally. */
  readonly serverUrl: string;
  /**
   * Decides who a person signed in through a provider is on this server, and re-validates
   * them when their session is refreshed. Without it the provider's subject is the principal
   * and the provider's `grantedScopes` its scopes. Required when an `oauth2` provider is used.
   */
  readonly upstreamLogin?: UpstreamLoginConfig;
  /** TTL for the cached OIDC discovery document(s), in milliseconds. @default 3600000 (1 hour) */
  readonly discoveryTtlMs?: number;
  /**
   * Optional credential login offered alongside providers on the unified login page.
   * Verified credentials mint a session through the same code/token flow, so a local login
   * is as isolated as a provider sign-in. May be the only method (no providers). Pass an
   * array to offer several methods side by side (e.g. username/password and API key/secret).
   */
  readonly localLogin?: LocalLoginConfig | readonly LocalLoginConfig[];
  /**
   * Enables the OAuth `client_credentials` grant, so machine clients can obtain a token
   * without a browser. Pass the returned `clientCredentialsHandler` to `AuthOptions`.
   */
  readonly clientCredentials?: ClientCredentialsConfig;
  /**
   * Clients that identify themselves by URL (Client ID Metadata Documents): the `client_id`
   * is an `https:` URL and this server fetches the client's metadata from it — from public
   * addresses only, without following redirects. On unless set to `false`; pass a policy to
   * restrict the hosts such clients are accepted from. Needs outbound HTTPS.
   *
   * @default true
   */
  readonly clientMetadata?: boolean | ClientMetadataPolicy;
  /**
   * Tokens bound to a key of the client (DPoP, RFC 9449). It is the client's choice per
   * request; a client that sends no proof gets bearer tokens as before.
   *
   * @default true
   */
  readonly dpop?: boolean;
  /** Lifetime of server-issued access tokens in ms. @default 3600000 (1 hour) */
  readonly accessTokenTtlMs?: number;
  /** Lifetime of server-issued refresh tokens in ms. @default 2592000000 (30 days) */
  readonly refreshTokenTtlMs?: number;
  /**
   * Custom login page renderer with application-specific branding.
   * Defaults to the framework's generic built-in page when omitted.
   */
  readonly renderLoginPage?: LoginPageRenderer;

  // ── timing / capacity ──
  readonly pendingAuthTtlMs?: number;
  readonly codeContextTtlMs?: number;
  readonly maxClients?: number;
  readonly maxPendingAuths?: number;
  /** Maximum number of live sessions; the oldest is evicted past this cap. @default 5000 */
  readonly maxTokens?: number;
}

// ============================================================================
// Resolution
// ============================================================================

/**
 * The scopes to request from a provider. An OpenID Connect request has to contain `openid`
 * (OIDC Core §3.1.2.1) — without it the provider issues no ID token and nobody could sign
 * in — so it is added when a configured scope list leaves it out.
 */
function requestedScopes(scopes: readonly string[], openIdConnect: boolean): string[] {
  return openIdConnect && !scopes.includes("openid") ? ["openid", ...scopes] : [...scopes];
}

/**
 * The origin of a configured `redirectHost`, or `undefined` when none is set.
 *
 * @throws When it is not a bare origin, or not an address a browser should be sent to
 */
function providerOriginForBrowsers(redirectHost: string | undefined): string | undefined {
  if (redirectHost === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(redirectHost);
  } catch {
    throw new Error(`createOAuthProvider: redirectHost is not a valid URL: ${redirectHost}`);
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new Error(
      `createOAuthProvider: redirectHost must be scheme, host and port only (got ${redirectHost}) — ` +
        `the path is taken from the provider's own endpoints`,
    );
  }
  validateProviderAddress(redirectHost);
  return url.origin;
}

/** Resolves a preset-backed provider (github / google / oidc). */
function resolvePresetProvider(cfg: PresetProviderConfig, options: CreateOAuthProviderOptions): ResolvedProvider {
  const preset = OAUTH_PRESETS[cfg.type];
  const common = {
    type: cfg.type,
    displayName: cfg.displayName ?? preset.defaultDisplayName,
    clientId: cfg.clientId,
    clientSecret: cfg.clientSecret,
    scopes: requestedScopes(cfg.scopes ?? preset.defaultScopes, preset.resolution.kind === "oidc"),
    tokenRequestContentType: preset.tokenRequestContentType,
    ...(preset.upstreamAuthorizeParams !== undefined && { upstreamAuthorizeParams: preset.upstreamAuthorizeParams }),
    grantedScopes: [...(cfg.grantedScopes ?? [])],
    describe: preset.describe,
  };

  if (preset.resolution.kind === "static") {
    const name = cfg.name ?? cfg.type;
    const connection: ProviderConnection = {
      ctx: { type: cfg.type, name },
      endpoints: preset.resolution.endpoints,
      tokenEndpointAuth: "client_secret_post",
      pkce: true,
    };
    return { ...common, name, connect: async () => connection };
  }

  // google | oidc — endpoints and signing keys come from the issuer's discovery document
  const configuredIssuer = (cfg.type === "github" ? undefined : cfg.issuer) ?? preset.resolution.defaultIssuer;
  if (!configuredIssuer) {
    throw new Error(`createOAuthProvider: '${cfg.type}' provider requires an issuer URL`);
  }
  const name = cfg.name ?? (cfg.type === "oidc" ? `oidc:${configuredIssuer}` : cfg.type);
  const browserOrigin = cfg.type === "oidc" ? providerOriginForBrowsers(cfg.redirectHost) : undefined;
  /** A URL of the provider as a person's browser has to address it. */
  const forBrowsers = (url: string): string => (browserOrigin === undefined ? url : withOrigin(url, browserOrigin));

  // Built once per discovery document: the verifier holds the provider's key set, which
  // should live as long as the document it came from.
  let current: { readonly discovered: DiscoveredOidcProvider; readonly connection: ProviderConnection } | undefined;
  const connect = async (): Promise<ProviderConnection> => {
    const discovered = await resolveOidcProvider(configuredIssuer, options.discoveryTtlMs);
    if (current?.discovered === discovered) return current.connection;

    logger.debug("Resolved %s provider via OIDC discovery (issuer %s)", cfg.type, discovered.issuer);
    const connection: ProviderConnection = {
      ctx: { type: cfg.type, name, issuer: discovered.issuer },
      endpoints: {
        authorizationUrl: forBrowsers(discovered.authorizationUrl),
        tokenUrl: discovered.tokenUrl,
        ...(discovered.userinfoUrl !== undefined && { userinfoUrl: discovered.userinfoUrl }),
      },
      tokenEndpointAuth: selectTokenEndpointAuth(discovered.tokenEndpointAuthMethods),
      // PKCE is sent unless the provider states that it cannot do S256; one that says nothing
      // ignores the parameters it does not know (RFC 6749 §3.1).
      pkce: discovered.codeChallengeMethods === undefined || discovered.codeChallengeMethods.includes("S256"),
      oidc: {
        issuer: discovered.issuer,
        responseIssuers: [...new Set([discovered.issuer, forBrowsers(discovered.issuer)])],
        idTokens: createIdTokenVerifier({
          issuer: discovered.issuer,
          jwksUri: discovered.jwksUri,
          clientId: cfg.clientId,
          supportedAlgorithms: discovered.idTokenSigningAlgorithms,
        }),
        issParameterSupported: discovered.issParameterSupported,
      },
    };
    current = { discovered, connection };
    return connection;
  };
  return { ...common, name, connect };
}

/** Resolves an explicit-endpoint (`oauth2`) provider. */
function resolveOAuth2Provider(cfg: OAuth2ProviderConfig): ResolvedProvider {
  const connection: ProviderConnection = {
    ctx: { type: "oauth2", name: cfg.name },
    endpoints: cfg.endpoints,
    tokenEndpointAuth: "client_secret_post",
    pkce: true,
  };
  return {
    type: "oauth2",
    name: cfg.name,
    displayName: cfg.displayName ?? cfg.name,
    clientId: cfg.clientId,
    clientSecret: cfg.clientSecret,
    scopes: [...(cfg.scopes ?? [])],
    tokenRequestContentType: cfg.tokenRequestContentType ?? "form",
    ...(cfg.upstreamAuthorizeParams !== undefined && { upstreamAuthorizeParams: cfg.upstreamAuthorizeParams }),
    grantedScopes: [...(cfg.grantedScopes ?? [])],
    connect: async () => connection,
  };
}

// ============================================================================
// Public Factory
// ============================================================================

/**
 * Creates this server's authorization server ({@link OAuthProviderResult}) with the given
 * ways to sign in.
 *
 * Providers are not contacted here: an OIDC provider's discovery document is fetched when a
 * sign-in first needs it (and again whenever its cache expires). A provider that starts
 * alongside this server, or is briefly down, therefore neither delays nor breaks the start —
 * the first attempt is made in the background and only logged when it fails.
 *
 * @param providers - Upstream provider config(s) people can sign in through; may be empty
 *   when `localLogin` or `clientCredentials` is configured
 * @param options - Server URL, hooks, and timing/capacity overrides
 * @returns Provider, route handlers, and dispose function
 * @throws When no way to obtain a token is configured, two providers share a name, an
 *   `oauth2` provider is used without `upstreamLogin`, or an OIDC provider has no issuer
 */
export async function createOAuthProvider(
  providers: OAuthProviderConfig | readonly OAuthProviderConfig[],
  options: CreateOAuthProviderOptions,
): Promise<OAuthProviderResult> {
  const configs: readonly OAuthProviderConfig[] = Array.isArray(providers) ? providers : [providers];

  if (configs.length === 0 && !options.localLogin && !options.clientCredentials) {
    throw new Error(
      "createOAuthProvider: at least one provider config, a localLogin, or clientCredentials is required",
    );
  }

  const serverCallbackUrl = `${stripTrailingSlashes(options.serverUrl)}/callback`;

  const resolved: ResolvedProvider[] = [];
  const seenNames = new Set<string>();
  for (const cfg of configs) {
    if (cfg.type === "oauth2" && !options.upstreamLogin) {
      throw new Error(
        `createOAuthProvider: 'oauth2' provider '${cfg.name}' requires options.upstreamLogin — ` +
          `there is no preset that knows how to read who signed in from its profile endpoint`,
      );
    }
    const provider = cfg.type === "oauth2" ? resolveOAuth2Provider(cfg) : resolvePresetProvider(cfg, options);
    if (seenNames.has(provider.name)) {
      throw new Error(
        `createOAuthProvider: duplicate provider name '${provider.name}' — provider names must be unique`,
      );
    }
    seenNames.add(provider.name);
    resolved.push(provider);
  }

  // Say early when a provider is misconfigured or not there yet — without waiting for it.
  for (const provider of resolved) {
    provider.connect().catch((error: unknown) => {
      logger.warn(
        'Sign-in provider "%s" is not usable yet (%s) — signing in through it will work once it is',
        provider.name,
        errorMessage(error),
      );
    });
  }

  const coreOptions: OAuthProviderCoreOptions = {
    ...(options.upstreamLogin !== undefined && { upstreamLogin: options.upstreamLogin }),
    ...(options.localLogin !== undefined && { localLogin: options.localLogin }),
    ...(options.clientCredentials !== undefined && { clientCredentials: options.clientCredentials }),
    ...(options.clientMetadata !== undefined && { clientMetadata: options.clientMetadata }),
    ...(options.dpop !== undefined && { dpop: options.dpop }),
    ...(options.accessTokenTtlMs !== undefined && { accessTokenTtlMs: options.accessTokenTtlMs }),
    ...(options.refreshTokenTtlMs !== undefined && { refreshTokenTtlMs: options.refreshTokenTtlMs }),
    ...(options.renderLoginPage !== undefined && { renderLoginPage: options.renderLoginPage }),
    ...(options.pendingAuthTtlMs !== undefined && { pendingAuthTtlMs: options.pendingAuthTtlMs }),
    ...(options.codeContextTtlMs !== undefined && { codeContextTtlMs: options.codeContextTtlMs }),
    ...(options.maxClients !== undefined && { maxClients: options.maxClients }),
    ...(options.maxPendingAuths !== undefined && { maxPendingAuths: options.maxPendingAuths }),
    ...(options.maxTokens !== undefined && { maxTokens: options.maxTokens }),
  };

  return createOAuthProviderCore(serverCallbackUrl, resolved, coreOptions);
}
