/**
 * Generic OAuth auth configuration resolver.
 *
 * Turns a declarative `[auth]` config section (master switch, a `providers` table, and a
 * `clients` table of pre-registered machine clients) into the {@link OAuthProviderConfig}
 * array consumed by {@link createOAuthProvider}, plus the resolved `enabled` flag, token
 * lifetimes, the policy for clients that identify themselves by URL, the DPoP switch and
 * `/mcp` enforcement metadata. This is the
 * reusable half of OAuth setup: any MCP server can describe its providers in config
 * and call {@link resolveAuthConfig} — only the decision who a signed-in person is on this
 * server (`upstreamLogin.resolve`) stays application-specific.
 *
 * Provider source-of-truth is the framework's own `[auth]` config-file section
 * (retained via {@link getRawAuthConfig}); the master switch additionally honours the
 * `MCP_AUTH_ENABLED` environment variable (or `.env` file, resolved via
 * {@link getFrameworkConfig}). Consumers that carry legacy/env-branded provider
 * configs can map them to {@link AuthProviderInput} and feed
 * {@link toOAuthProviderConfigs} directly.
 *
 * @module server/auth/auth-config
 */

import { readFileSync } from "node:fs";
import { getRawAuthConfig, getFrameworkConfig } from "../../config/config-cache.js";
import { logger as baseLogger } from "../../logger/index.js";
import type { ClientMetadataPolicy, OAuthProviderConfig, RegisteredClient } from "./oauth/index.js";
import { MIN_CLIENT_SECRET_LENGTH } from "./oauth/client-credentials.js";
import { parsePublicKeys, type PublicJwk } from "./oauth/client-keys.js";
import { errorMessage } from "../../utils/error-helpers.js";
import { isLoopbackBindAddress } from "../../utils/string-helpers.js";
import { ConfigurationError } from "../../errors/index.js";
import type { AuthOptions } from "./types.js";

const logger = baseLogger.child({ component: "auth-config" });

const AuthDefaultMessages = {
  NO_WAY_TO_SIGN_IN:
    "Authentication is on, but nobody could sign in: no provider ([auth.providers.*], MCP_AUTH_OIDC_*) and no " +
    "client ([auth.clients.*], MCP_AUTH_SERVICE_CLIENT_*) is configured. Configure one, or set " +
    "MCP_AUTH_ENABLED=false to run without authentication.",
  AUTH_OPTION_MISSING:
    "Authentication is switched on (MCP_AUTH_ENABLED or [auth].enabled), but this server was started without " +
    "the `auth` option, so it would run without any. Pass `auth` to createServer(), or set MCP_AUTH_ENABLED=false.",
  OPEN_ON_NETWORK:
    "This server would listen on %s without authentication, open to anyone who can reach it. Pass the `auth` " +
    "option to createServer(), bind to 127.0.0.1, or set MCP_AUTH_ENABLED=false if that is what you want.",
  RUNNING_OPEN: "Running without authentication on %s: anyone who can reach this address can use the server.",
} as const;

/**
 * Declarative, transport-agnostic description of one upstream OAuth provider.
 *
 * Field aliases mirror common IdP/config conventions: `id`/`client_id`/`clientId`
 * and `secret`/`client_secret`/`clientSecret` are all accepted. `type` may be omitted
 * when the routing name is a known preset (`google`, `github`); anything else is `oidc`
 * and requires an `issuer`.
 */
export interface AuthProviderInput {
  /** Whether the provider is active. Treated as `true` when omitted. */
  readonly enabled?: boolean | undefined;
  /** Provider kind. Inferred from the routing name when omitted. */
  readonly type?: "google" | "github" | "oidc" | undefined;
  /** OAuth client ID (alias of `client_id` / `clientId`). */
  readonly id?: string | undefined;
  readonly client_id?: string | undefined;
  readonly clientId?: string | undefined;
  /** OAuth client secret (alias of `client_secret` / `clientSecret`). */
  readonly secret?: string | undefined;
  readonly client_secret?: string | undefined;
  readonly clientSecret?: string | undefined;
  /** Path to a file containing the client secret (Docker secrets). */
  readonly secret_file?: string | undefined;
  /** OIDC issuer URL (required for `oidc`; optional override for `google`). */
  readonly issuer?: string | undefined;
  /** Requested upstream scopes. */
  readonly scopes?: readonly string[] | undefined;
  /** Address browsers reach the provider at, when it differs from `issuer` (`oidc` only). */
  readonly redirect_host?: string | undefined;
  /** Label of the provider's button on the login page. */
  readonly display_name?: string | undefined;
  /** MCP scopes granted to everyone who signs in through this provider (default mapping only). */
  readonly granted_scopes?: readonly string[] | undefined;
}

/**
 * Declarative description of one pre-registered `client_credentials` client
 * (`[auth.clients.<id>]`). It authenticates with a secret, with a key (`private_key_jwt`),
 * or — when both are configured — with either. Each is given inline or read from a file;
 * the inline value takes precedence when both are set.
 */
export interface AuthClientInput {
  /** Whether the client is active. Treated as `true` when omitted. */
  readonly enabled?: boolean | undefined;
  /** Client secret (at least {@link MIN_CLIENT_SECRET_LENGTH} characters). */
  readonly secret?: string | undefined;
  /** Path to a file containing the client secret (Docker secrets). */
  readonly secret_file?: string | undefined;
  /** The client's public key: a PEM public key, a JWK or a JWK Set. */
  readonly public_key?: string | undefined;
  /** Path to a file containing the client's public key. */
  readonly public_key_file?: string | undefined;
  /** Upper bound for the scopes the client can obtain. */
  readonly scopes?: readonly string[] | undefined;
  /** Free-form description. */
  readonly description?: string | undefined;
}

/** Resolved auth configuration ready to drive `createOAuthProvider` + middleware. */
export interface ResolvedAuthConfig {
  /** Whether MCP-server user authentication is active. */
  readonly enabled: boolean;
  /** Fully-formed provider configs (only complete, enabled providers). */
  readonly providers: OAuthProviderConfig[];
  /** Pre-registered `client_credentials` clients (only enabled ones with a usable secret or key). */
  readonly clients: RegisteredClient[];
  /**
   * Clients that identify themselves by URL: `false` when switched off
   * (`MCP_AUTH_CLIENT_METADATA`), otherwise the policy for them — pass it on as
   * `createOAuthProvider`'s `clientMetadata`.
   */
  readonly clientMetadata: ClientMetadataPolicy | false;
  /** Whether DPoP is offered (`MCP_AUTH_DPOP`) — pass it on as `createOAuthProvider`'s `dpop`. */
  readonly dpop: boolean;
  /** Whether header-based API-key authentication was switched on (`MCP_AUTH_API_KEY_HEADER`). */
  readonly apiKeyHeader: boolean;
  /** Lifetime of server-issued access tokens in ms (`MCP_AUTH_ACCESS_TOKEN_TTL`, default 1 hour). */
  readonly accessTokenTtlMs: number;
  /** Lifetime of server-issued refresh tokens in ms (`MCP_AUTH_REFRESH_TOKEN_TTL`, default 30 days). */
  readonly refreshTokenTtlMs: number;
  /** Required scopes for the `/mcp` endpoint, when configured. */
  readonly requiredScopes?: string[] | undefined;
}

/** Routing name of the provider configured through the `MCP_AUTH_OIDC_*` environment variables. */
const ENV_OIDC_PROVIDER = "oidc";

/** Infer a provider kind from its routing name. Unknown names are treated as generic OIDC. */
function inferProviderType(name: string): "google" | "github" | "oidc" {
  const n = name.toLowerCase();
  if (n === "google") return "google";
  if (n === "github") return "github";
  return "oidc";
}

/**
 * Map a declarative `{ name → provider }` table to {@link OAuthProviderConfig}s.
 *
 * Skips providers that are explicitly disabled or have no credentials at all (an
 * empty stub). A provider that is enabled but only *partially* configured (missing
 * one of clientId/clientSecret, or an `oidc`/non-preset provider missing its issuer)
 * is skipped with a warning so the misconfiguration is visible without crashing startup.
 *
 * @param providers - Provider table keyed by routing name, or `undefined`
 * @returns Provider configs in declaration order
 */
export function toOAuthProviderConfigs(
  providers: Readonly<Record<string, AuthProviderInput>> | undefined,
): OAuthProviderConfig[] {
  if (!providers) return [];

  const result: OAuthProviderConfig[] = [];

  for (const [name, p] of Object.entries(providers)) {
    if (p.enabled === false) continue;

    const clientId = p.clientId ?? p.client_id ?? p.id;
    const clientSecret = p.clientSecret ?? p.client_secret ?? p.secret ?? readSecretFile(p.secret_file);
    const type = p.type ?? inferProviderType(name);

    // No credentials at all → treat as an unconfigured stub, silently skip.
    if (!clientId && !clientSecret && !p.issuer) continue;

    if (!clientId || !clientSecret) {
      logger.warn('Auth provider "%s" is enabled but missing client id/secret — skipping', name);
      continue;
    }

    // The table key is the provider's routing name — it tells two providers of one kind
    // apart and is the namespace of its users' default principal ids.
    const common = {
      name,
      clientId,
      clientSecret,
      ...(p.scopes && p.scopes.length > 0 && { scopes: [...p.scopes] }),
      ...(p.display_name && { displayName: p.display_name }),
      ...(p.granted_scopes && p.granted_scopes.length > 0 && { grantedScopes: [...p.granted_scopes] }),
    };

    if (type === "github") {
      result.push({ type: "github", ...common });
    } else if (type === "google") {
      result.push({ type: "google", ...common, ...(p.issuer && { issuer: p.issuer }) });
    } else {
      if (!p.issuer) {
        logger.warn('OIDC auth provider "%s" is missing an issuer URL — skipping', name);
        continue;
      }
      result.push({
        type: "oidc",
        ...common,
        issuer: p.issuer,
        ...(p.redirect_host && { redirectHost: p.redirect_host }),
      });
    }
  }

  return result;
}

/** Reads a secret from a file (Docker secrets pattern). `undefined` when unset or unreadable. */
function readSecretFile(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- path comes from the operator's own config
    return readFileSync(filePath, "utf-8").trim();
  } catch {
    return undefined;
  }
}

/**
 * Map a declarative `{ client_id → client }` table to {@link RegisteredClient}s.
 *
 * A client that is enabled but has neither a readable secret nor a readable public key is
 * skipped with an error log — and so is one where either of them is configured but not
 * usable (a secret shorter than {@link MIN_CLIENT_SECRET_LENGTH} characters, a key that is
 * private, unreadable or too weak): a machine credential that can be guessed, or that is
 * not what its operator meant, must not become usable just because it was configured.
 *
 * @param clients - Client table keyed by `client_id`, or `undefined`
 * @returns Usable clients in declaration order
 */
export function toRegisteredClients(
  clients: Readonly<Record<string, AuthClientInput>> | undefined,
): RegisteredClient[] {
  if (!clients) return [];

  const result: RegisteredClient[] = [];
  for (const [id, client] of Object.entries(clients)) {
    if (client.enabled === false) continue;

    const secretConfigured = client.secret !== undefined || client.secret_file !== undefined;
    const keyConfigured = client.public_key !== undefined || client.public_key_file !== undefined;
    if (!secretConfigured && !keyConfigured) {
      logger.error(
        'Auth client "%s" has neither a secret (secret / secret_file) nor a public key ' +
          "(public_key / public_key_file) — client disabled",
        id,
      );
      continue;
    }

    const secret = client.secret ?? readSecretFile(client.secret_file);
    if (secretConfigured && !secret) {
      logger.error('Auth client "%s" has no readable secret (secret / secret_file) — client disabled', id);
      continue;
    }
    if (secret !== undefined && secret.length < MIN_CLIENT_SECRET_LENGTH) {
      logger.error(
        'Auth client "%s" has a secret shorter than %d characters — client disabled',
        id,
        MIN_CLIENT_SECRET_LENGTH,
      );
      continue;
    }

    let publicKeys: PublicJwk[] | undefined;
    if (keyConfigured) {
      try {
        publicKeys = parsePublicKeys(client.public_key ?? readSecretFile(client.public_key_file) ?? "");
      } catch (error) {
        logger.error(
          'Auth client "%s" has no usable public key (public_key / public_key_file): %s — client disabled',
          id,
          errorMessage(error),
        );
        continue;
      }
    }

    result.push({
      id,
      ...(secret !== undefined && { secret }),
      ...(publicKeys !== undefined && { publicKeys }),
      ...(client.scopes && client.scopes.length > 0 && { scopes: [...client.scopes] }),
      ...(client.description && { description: client.description }),
    });
  }
  return result;
}

/**
 * Refuses to start an HTTP server whose authentication is not what its settings ask for, so that
 * no server ends up open by accident:
 * - auth switched on, but no `auth` option to enforce it: an error
 * - no `auth` option and no decision either, on an address others can reach: an error
 * - running open by decision, or on loopback: a warning
 *
 * @param auth - The server's `auth` option; `enabled: false` counts as the decision to run open
 * @throws {@link ConfigurationError} in the first two cases
 */
export function assertHttpAuthDecision(auth: Pick<AuthOptions, "enabled"> | undefined): void {
  if (auth && auth.enabled !== false) return;

  const config = getFrameworkConfig();
  const decision = config.MCP_AUTH_ENABLED ?? getRawAuthConfig()?.enabled ?? auth?.enabled;
  if (decision === true) {
    throw ConfigurationError.invalid(AuthDefaultMessages.AUTH_OPTION_MISSING);
  }
  if (decision === undefined && !isLoopbackBindAddress(config.MCP_BIND_HOST)) {
    throw ConfigurationError.invalid(AuthDefaultMessages.OPEN_ON_NETWORK.replace("%s", config.MCP_BIND_HOST));
  }
  logger.warn(AuthDefaultMessages.RUNNING_OPEN, config.MCP_BIND_HOST);
}

/**
 * Resolve the framework `[auth]` config section into a {@link ResolvedAuthConfig}.
 *
 * The master switch precedence is: `MCP_AUTH_ENABLED` (env var, or `.env` file via
 * {@link getFrameworkConfig}) → `[auth].enabled` file flag → on. Providers come from the
 * `[auth.providers.*]` tables, pre-registered clients from `[auth.clients.*]` plus the
 * `MCP_AUTH_SERVICE_CLIENT_*` environment shorthand (which wins over a file client of the same id).
 *
 * Auth that is on needs a way to sign in, or nobody could use the server: a provider, a client, or
 * a login of the server's own (`ownLogin`). Without one this throws. On stdio, where auth does not
 * apply, it reports auth as off instead.
 *
 * @param options.ownLogin - The server offers a login of its own (e.g. local username/password),
 *   so "no providers configured" doesn't mean "no way to log in".
 * @param options.defaultEnabled - Pass `false` to keep auth off unless it is switched on through
 *   the env var or the config file.
 * @returns The resolved auth configuration
 * @throws {@link ConfigurationError} when auth is on and there is no way to sign in
 */
export function resolveAuthConfig(options?: {
  readonly ownLogin?: boolean;
  readonly defaultEnabled?: false;
}): ResolvedAuthConfig {
  const raw = getRawAuthConfig();
  const config = getFrameworkConfig();

  const providerTable: Record<string, AuthProviderInput> = { ...raw?.providers };
  if (config.MCP_AUTH_OIDC_ISSUER) {
    providerTable[ENV_OIDC_PROVIDER] = {
      type: "oidc",
      issuer: config.MCP_AUTH_OIDC_ISSUER,
      redirect_host: config.MCP_AUTH_OIDC_REDIRECT_HOST,
      client_id: config.MCP_AUTH_OIDC_CLIENT_ID,
      client_secret: config.MCP_AUTH_OIDC_CLIENT_SECRET,
      secret_file: config.MCP_AUTH_OIDC_CLIENT_SECRET_FILE,
      scopes: config.MCP_AUTH_OIDC_SCOPES,
      display_name: config.MCP_AUTH_OIDC_NAME,
    };
  }
  const providers = toOAuthProviderConfigs(providerTable);

  const clientTable: Record<string, AuthClientInput> = { ...raw?.clients };
  if (config.MCP_AUTH_SERVICE_CLIENT_ID) {
    clientTable[config.MCP_AUTH_SERVICE_CLIENT_ID] = {
      secret: config.MCP_AUTH_SERVICE_CLIENT_SECRET,
      secret_file: config.MCP_AUTH_SERVICE_CLIENT_SECRET_FILE,
      public_key: config.MCP_AUTH_SERVICE_CLIENT_PUBLIC_KEY,
      public_key_file: config.MCP_AUTH_SERVICE_CLIENT_PUBLIC_KEY_FILE,
      scopes: config.MCP_AUTH_SERVICE_CLIENT_SCOPES,
    };
  }

  const clients = toRegisteredClients(clientTable);

  const switchedOn = config.MCP_AUTH_ENABLED ?? raw?.enabled ?? options?.defaultEnabled ?? true;
  const canSignIn = options?.ownLogin === true || providers.length > 0 || clients.length > 0;
  if (switchedOn && !canSignIn && config.MCP_TRANSPORT !== "stdio") {
    throw ConfigurationError.invalid(AuthDefaultMessages.NO_WAY_TO_SIGN_IN);
  }
  const enabled = switchedOn && (canSignIn || config.MCP_TRANSPORT !== "stdio");

  const metadataHosts = config.MCP_AUTH_CLIENT_METADATA_HOSTS;
  const clientMetadata: ClientMetadataPolicy | false = config.MCP_AUTH_CLIENT_METADATA
    ? { ...(metadataHosts && metadataHosts.length > 0 && { allowedHosts: [...metadataHosts] }) }
    : false;

  return {
    enabled,
    providers,
    clients,
    clientMetadata,
    dpop: config.MCP_AUTH_DPOP,
    apiKeyHeader: config.MCP_AUTH_API_KEY_HEADER,
    accessTokenTtlMs: config.MCP_AUTH_ACCESS_TOKEN_TTL,
    refreshTokenTtlMs: config.MCP_AUTH_REFRESH_TOKEN_TTL,
    ...(config.MCP_AUTH_REQUIRED_SCOPES &&
      config.MCP_AUTH_REQUIRED_SCOPES.length > 0 && { requiredScopes: [...config.MCP_AUTH_REQUIRED_SCOPES] }),
  };
}
