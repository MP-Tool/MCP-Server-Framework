/**
 * OAuth Discovery Client
 *
 * Fetches and caches OpenID Connect Discovery documents (RFC 8414 / OpenID Connect Discovery 1.0).
 * Used by {@link createOAuthProvider} to auto-discover upstream OAuth endpoints.
 *
 * The discovery document is fetched from `{issuer}/.well-known/openid-configuration`
 * and cached with a configurable TTL (default: 1 hour). Subsequent calls to
 * {@link getOidcDiscovery} return the cached version until the TTL expires.
 *
 * @example
 * ```typescript
 * const doc = await getOidcDiscovery('https://auth.example.com');
 * console.log(doc.authorization_endpoint); // https://auth.example.com/authorize
 * console.log(doc.token_endpoint);         // https://auth.example.com/token
 * ```
 *
 * @module server/auth/oauth/discovery
 */

import { logger as baseLogger } from "../../../logger/index.js";
import { isLocalHost, stripTrailingSlashes } from "../../../utils/string-helpers.js";
import { assertJsonContentType, INSECURE_ISSUER_ENV, insecureHttpAllowed, OAUTH_FETCH_TIMEOUT_MS } from "./http.js";

// ============================================================================
// Logger
// ============================================================================

const LogMessages = {
  FETCHING: "Fetching OIDC discovery from %s",
  CACHED: "Using cached OIDC discovery for %s (age: %ds)",
  REFRESHING: "Refreshing expired OIDC discovery for %s (age: %ds, ttl: %ds)",
  FETCHED: "OIDC discovery fetched: authorization=%s token=%s userinfo=%s",
  MISSING_FIELDS: "OIDC discovery at %s missing required fields: %s",
  FETCH_FAILED: "OIDC discovery fetch failed for %s: %s",
  ISSUER_MISMATCH: "OIDC discovery issuer mismatch: expected %s, got %s",
  SSRF_BLOCKED: "OIDC discovery blocked: %s — %s",
} as const;

const logger = baseLogger.child({ component: "oauth-discovery" });

// ============================================================================
// Constants
// ============================================================================

/** Default TTL for cached discovery documents (1 hour) */
const DEFAULT_DISCOVERY_TTL_MS = 60 * 60 * 1000;

/** Maximum number of cached OIDC discovery documents */
const MAX_DISCOVERY_CACHE_SIZE = 50;

/**
 * Hostnames and IP patterns that must never be fetched (SSRF protection).
 * Covers private IPv4 ranges (RFC 1918), link-local, loopback, and cloud metadata endpoints.
 */
const BLOCKED_HOST_PATTERNS: readonly RegExp[] = [
  /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/, // IPv4 loopback
  /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/, // 10.0.0.0/8
  /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/, // 172.16.0.0/12
  /^192\.168\.\d{1,3}\.\d{1,3}$/, // 192.168.0.0/16
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/, // 100.64.0.0/10 (carrier-grade NAT, Tailscale)
  /^169\.254\.\d{1,3}\.\d{1,3}$/, // Link-local
  /^0\.0\.0\.0$/, // Unspecified
  /^\[?::1\]?$/, // IPv6 loopback
  /^\[?::ffff:/i, // IPv6-mapped IPv4 (e.g. ::ffff:192.168.1.1)
  /^\[?fe80:/i, // IPv6 link-local
  /^\[?fc00:/i, // IPv6 unique local
  /^\[?fd/i, // IPv6 unique local
];

/** Link-local addresses — where cloud metadata services live. Never fetched, whoever asks. */
const LINK_LOCAL_PATTERNS: readonly RegExp[] = [/^169\.254\.\d{1,3}\.\d{1,3}$/, /^\[?fe80:/i];

/** Hostnames that are always blocked regardless of scheme */
const BLOCKED_HOSTNAMES = new Set([
  "metadata.google.internal", // GCP metadata
  "metadata.azure.internal", // Azure metadata (IMDS hostname variant)
]);

// ============================================================================
// Types
// ============================================================================

/**
 * Subset of an OpenID Connect Discovery document relevant for signing users in.
 *
 * @see https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata
 */
export interface OidcDiscoveryDocument {
  /** REQUIRED. URL of the authorization endpoint */
  readonly authorization_endpoint: string;

  /** REQUIRED. URL of the token endpoint */
  readonly token_endpoint: string;

  /** RECOMMENDED. URL of the UserInfo endpoint */
  readonly userinfo_endpoint?: string;

  /** URL of the provider's JSON Web Key Set (used to validate ID token signatures) */
  readonly jwks_uri?: string;

  /** URL of the token revocation endpoint (RFC 7009) */
  readonly revocation_endpoint?: string;

  /** JSON array of OAuth 2.0 scope values supported */
  readonly scopes_supported?: readonly string[];

  /** JSON array of client authentication methods supported at the token endpoint */
  readonly token_endpoint_auth_methods_supported?: readonly string[];

  /** Signature algorithms the provider may use for ID tokens */
  readonly id_token_signing_alg_values_supported?: readonly string[];

  /** PKCE challenge methods the provider supports (RFC 8414) */
  readonly code_challenge_methods_supported?: readonly string[];

  /** Whether authorization responses carry the issuer as `iss` (RFC 9207) */
  readonly authorization_response_iss_parameter_supported?: boolean;

  /**
   * REQUIRED. The issuer identifier, exactly as the provider states it — the value its ID
   * tokens carry as `iss`. Equal to the requested issuer URL apart from a trailing slash.
   */
  readonly issuer: string;
}

/** Options of {@link fetchOidcDiscovery} and {@link getOidcDiscovery}. */
export interface OidcDiscoveryOptions {
  /**
   * Set this only for an issuer that comes from the server's own configuration.
   *
   * By default the issuer is treated as something that may have come from anywhere: it has
   * to be a public HTTPS address (or loopback), so that a URL someone else supplied cannot
   * point this server's requests at its internal network. An operator's own provider, on
   * the other hand, very often lives on a private address — with this set, private hosts
   * are accepted, and plain HTTP once plain-HTTP OAuth is allowed for the deployment.
   *
   * @default false
   */
  readonly trustedIssuer?: boolean | undefined;
}

/** Internal cache entry */
interface CacheEntry {
  readonly document: OidcDiscoveryDocument;
  readonly fetchedAt: number;
}

// ============================================================================
// Cache
// ============================================================================

const discoveryCache = new Map<string, CacheEntry>();

// ============================================================================
// SSRF Protection
// ============================================================================

/**
 * Validates a URL against SSRF attacks before fetching.
 *
 * Rules:
 * - Only `https:` is allowed in production. `http:` is permitted only for
 *   `localhost` / `127.0.0.1` (local development).
 * - Private IP ranges, link-local addresses, and cloud metadata endpoints are blocked.
 * - Non-standard ports on public hosts are allowed (common for dev/staging OIDC providers).
 *
 * @throws If the URL is unsafe for server-side fetch
 */
function validateDiscoveryUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`OIDC discovery URL is not a valid URL: ${url}`);
  }

  // Scheme validation: only https in production, http only for localhost
  const isLocalhost = isLocalHost(parsed.hostname);
  if (parsed.protocol === "http:" && !isLocalhost) {
    throw new Error(`OIDC discovery URL must use HTTPS: ${url}. ` + `HTTP is only allowed for localhost development.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`OIDC discovery URL must use HTTPS (got ${parsed.protocol}): ${url}`);
  }

  // Blocked hostname check (cloud metadata services)
  if (BLOCKED_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
    throw new Error(`OIDC discovery URL targets a blocked host: ${parsed.hostname}`);
  }

  // Blocked IP pattern check (private networks, link-local, loopback)
  // Skip for localhost — explicitly allowed above for development
  if (!isLocalhost) {
    for (const pattern of BLOCKED_HOST_PATTERNS) {
      if (pattern.test(parsed.hostname)) {
        throw new Error(`OIDC discovery URL targets a private/internal address: ${parsed.hostname}`);
      }
    }
  }
}

/**
 * Validates an address of the provider that an operator configured — the issuer, before its
 * discovery document is fetched, or the address browsers reach the provider at.
 *
 * Unlike the endpoints a discovery document names, this URL is the operator's own statement
 * of where their identity provider lives — and for a self-hosted provider that is very often
 * a private address. Private hosts are therefore fine here. What is not: link-local and
 * cloud-metadata addresses (never an identity provider), and plain HTTP beyond loopback
 * unless the operator has allowed plain-HTTP OAuth for this deployment as a whole.
 *
 * @throws If the URL cannot be an identity provider this server should talk to
 */
export function validateProviderAddress(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`OIDC issuer is not a valid URL: ${url}`);
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLocalhost = isLocalHost(hostname);

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`OIDC issuer must use HTTPS (got ${parsed.protocol}): ${url}`);
  }
  if (parsed.protocol === "http:" && !isLocalhost && !insecureHttpAllowed()) {
    throw new Error(
      `OIDC issuer must use HTTPS: ${url}. Plain HTTP is accepted for localhost, or — if the network ` +
        `itself encrypts the traffic — when the server is started with ${INSECURE_ISSUER_ENV}=true.`,
    );
  }
  if (BLOCKED_HOSTNAMES.has(hostname) || LINK_LOCAL_PATTERNS.some((pattern) => pattern.test(hostname))) {
    throw new Error(`OIDC issuer targets a blocked host: ${parsed.hostname}`);
  }
}

/** Applies the rule for an issuer: the strict one, unless the caller vouches for it. */
function assertFetchableIssuer(discoveryUrl: string, options: OidcDiscoveryOptions): void {
  if (options.trustedIssuer === true) validateProviderAddress(discoveryUrl);
  else validateDiscoveryUrl(discoveryUrl);
}

/**
 * Validates an endpoint a discovery document names. An endpoint on the issuer's own origin
 * is covered by the operator's choice of issuer; one anywhere else has to be a public
 * address, so a document cannot point this server's requests — which carry the client
 * secret — at something internal.
 *
 * @throws If the endpoint must not be contacted
 */
function validateDiscoveredEndpoint(url: string, issuerOrigin: string): void {
  let origin: string | undefined;
  try {
    origin = new URL(url).origin;
  } catch {
    // Not a URL at all — validateDiscoveryUrl reports it.
  }
  if (origin === issuerOrigin) return;
  validateDiscoveryUrl(url);
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Fetches an OIDC discovery document from the well-known endpoint.
 *
 * Always makes a network request — does NOT use the cache.
 * Prefer {@link getOidcDiscovery} for cached access.
 *
 * @param issuerUrl - OIDC issuer URL (e.g. `https://auth.example.com`)
 * @param options - Whether the issuer is the server's own configuration (see {@link OidcDiscoveryOptions})
 * @returns Parsed and validated discovery document
 * @throws If the issuer must not be contacted, the fetch fails or required fields are missing
 */
export async function fetchOidcDiscovery(
  issuerUrl: string,
  options: OidcDiscoveryOptions = {},
): Promise<OidcDiscoveryDocument> {
  const normalizedIssuer = stripTrailingSlashes(issuerUrl);
  const discoveryUrl = `${normalizedIssuer}/.well-known/openid-configuration`;

  // SSRF protection: validate URL before fetching (CWE-918)
  try {
    assertFetchableIssuer(discoveryUrl, options);
  } catch (err) {
    const reason = err instanceof Error ? err.message : "invalid URL";
    logger.error(LogMessages.SSRF_BLOCKED, discoveryUrl, reason);
    throw err;
  }

  logger.debug(LogMessages.FETCHING, discoveryUrl);

  let response: globalThis.Response;
  try {
    response = await fetch(discoveryUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "network error";
    logger.error(LogMessages.FETCH_FAILED, discoveryUrl, message);
    throw new Error(`OIDC discovery fetch failed for ${normalizedIssuer}: ${message}`, { cause: err });
  }

  if (!response.ok) {
    throw new Error(
      `OIDC discovery failed for ${normalizedIssuer}: HTTP ${response.status}. ` +
        `Ensure the provider supports OpenID Connect Discovery at ${discoveryUrl}`,
    );
  }

  assertJsonContentType(response, `OIDC discovery at ${discoveryUrl}`);
  const data = (await response.json()) as Record<string, unknown>;

  // Validate required fields
  const missing: string[] = [];
  if (typeof data.authorization_endpoint !== "string") missing.push("authorization_endpoint");
  if (typeof data.token_endpoint !== "string") missing.push("token_endpoint");
  if (typeof data.issuer !== "string") missing.push("issuer");

  if (missing.length > 0) {
    logger.error(LogMessages.MISSING_FIELDS, discoveryUrl, missing.join(", "));
    throw new Error(`OIDC discovery at ${discoveryUrl} is missing required fields: ${missing.join(", ")}`);
  }

  const document: OidcDiscoveryDocument = {
    authorization_endpoint: data.authorization_endpoint as string,
    token_endpoint: data.token_endpoint as string,
    ...(typeof data.userinfo_endpoint === "string" && {
      userinfo_endpoint: data.userinfo_endpoint,
    }),
    ...(typeof data.jwks_uri === "string" && {
      jwks_uri: data.jwks_uri,
    }),
    ...(typeof data.revocation_endpoint === "string" && {
      revocation_endpoint: data.revocation_endpoint,
    }),
    ...(Array.isArray(data.scopes_supported) && {
      scopes_supported: data.scopes_supported.filter((s): s is string => typeof s === "string"),
    }),
    ...(Array.isArray(data.token_endpoint_auth_methods_supported) && {
      token_endpoint_auth_methods_supported: data.token_endpoint_auth_methods_supported.filter(
        (s): s is string => typeof s === "string",
      ),
    }),
    ...(Array.isArray(data.id_token_signing_alg_values_supported) && {
      id_token_signing_alg_values_supported: data.id_token_signing_alg_values_supported.filter(
        (s): s is string => typeof s === "string",
      ),
    }),
    ...(Array.isArray(data.code_challenge_methods_supported) && {
      code_challenge_methods_supported: data.code_challenge_methods_supported.filter(
        (s): s is string => typeof s === "string",
      ),
    }),
    ...(data.authorization_response_iss_parameter_supported === true && {
      authorization_response_iss_parameter_supported: true,
    }),
    issuer: data.issuer as string,
  };

  // OIDC Discovery §4.3: the issuer in the document MUST match the one it was fetched for.
  // Only a trailing slash is forgiven — operators write the issuer with or without it.
  if (stripTrailingSlashes(document.issuer) !== normalizedIssuer) {
    logger.error(LogMessages.ISSUER_MISMATCH, normalizedIssuer, document.issuer);
    throw new Error(
      `OIDC discovery issuer mismatch: requested ${normalizedIssuer} but document declares ${document.issuer}. ` +
        `This may indicate a misconfigured or compromised OIDC provider.`,
    );
  }

  // SSRF (CWE-918): the endpoints returned inside the document are attacker-influenceable
  // if the provider is compromised or MITM'd — and the framework later POSTs the OAuth
  // client_secret to token_endpoint/revocation_endpoint and the user's bearer token to
  // userinfo_endpoint. Re-run the same host allowlist that guarded the discovery URL on
  // every endpoint so a malicious document cannot redirect those requests at an internal
  // address (e.g. cloud metadata). The issuer match above does not constrain endpoint hosts.
  const endpointFields: ReadonlyArray<[string, string | undefined]> = [
    ["authorization_endpoint", document.authorization_endpoint],
    ["token_endpoint", document.token_endpoint],
    ["userinfo_endpoint", document.userinfo_endpoint],
    ["revocation_endpoint", document.revocation_endpoint],
    ["jwks_uri", document.jwks_uri],
  ];
  const issuerOrigin = new URL(discoveryUrl).origin;
  for (const [field, url] of endpointFields) {
    if (url === undefined) continue;
    try {
      validateDiscoveredEndpoint(url, issuerOrigin);
    } catch (err) {
      const reason = err instanceof Error ? err.message : "invalid URL";
      logger.error(LogMessages.SSRF_BLOCKED, url, reason);
      throw new Error(`OIDC discovery ${field} is unsafe: ${reason}`, { cause: err });
    }
  }

  logger.debug(
    LogMessages.FETCHED,
    document.authorization_endpoint,
    document.token_endpoint,
    document.userinfo_endpoint ?? "(none)",
  );

  return document;
}

/**
 * Returns an OIDC discovery document, using a TTL-based cache.
 *
 * If a cached document exists and is within the TTL, returns it immediately.
 * Otherwise, fetches a fresh document and updates the cache.
 *
 * @param issuerUrl - OIDC issuer URL (e.g. `https://auth.example.com`)
 * @param ttlMs - Cache TTL in milliseconds (default: 1 hour)
 * @returns Cached or freshly fetched discovery document
 */
export async function getOidcDiscovery(
  issuerUrl: string,
  ttlMs: number = DEFAULT_DISCOVERY_TTL_MS,
  options: OidcDiscoveryOptions = {},
): Promise<OidcDiscoveryDocument> {
  const normalizedIssuer = stripTrailingSlashes(issuerUrl);
  // Before the cache is consulted: a document that was fetched for the operator's own
  // issuer must not be handed to a caller who is not allowed to reach that issuer.
  assertFetchableIssuer(`${normalizedIssuer}/.well-known/openid-configuration`, options);
  const cached = discoveryCache.get(normalizedIssuer);

  if (cached) {
    const ageMs = Date.now() - cached.fetchedAt;
    if (ageMs < ttlMs) {
      logger.debug(LogMessages.CACHED, normalizedIssuer, Math.floor(ageMs / 1000));
      return cached.document;
    }
    logger.debug(LogMessages.REFRESHING, normalizedIssuer, Math.floor(ageMs / 1000), Math.floor(ttlMs / 1000));
  }

  const document = await fetchOidcDiscovery(normalizedIssuer, options);

  // Evict oldest entry if cache is full
  if (discoveryCache.size >= MAX_DISCOVERY_CACHE_SIZE && !discoveryCache.has(normalizedIssuer)) {
    const oldestKey = discoveryCache.keys().next().value;
    if (oldestKey !== undefined) discoveryCache.delete(oldestKey);
  }

  discoveryCache.set(normalizedIssuer, { document, fetchedAt: Date.now() });
  return document;
}

/**
 * Clears the OIDC discovery cache.
 * Primarily for testing and hot-reload scenarios.
 */
export function clearOidcDiscoveryCache(): void {
  discoveryCache.clear();
}

/**
 * One resolved view per cached discovery document: as long as the document is the same, so
 * is the object returned for it — callers can tell "nothing changed" by identity and keep
 * what they built on top (e.g. the provider's key set).
 */
const resolvedByDocument = new WeakMap<OidcDiscoveryDocument, DiscoveredOidcProvider>();

/** What {@link resolveOidcProvider} takes from a provider's discovery document. */
export interface DiscoveredOidcProvider {
  /** Issuer identifier as the provider states it — the `iss` of its ID tokens. */
  readonly issuer: string;
  readonly authorizationUrl: string;
  readonly tokenUrl: string;
  readonly userinfoUrl: string | undefined;
  /** Where the provider publishes its ID-token signing keys. */
  readonly jwksUri: string;
  readonly idTokenSigningAlgorithms: readonly string[] | undefined;
  readonly tokenEndpointAuthMethods: readonly string[] | undefined;
  /** `undefined` when the provider does not say; PKCE with S256 is then attempted. */
  readonly codeChallengeMethods: readonly string[] | undefined;
  /** Whether the provider announces `iss` in its authorization responses (RFC 9207). */
  readonly issParameterSupported: boolean;
}

/**
 * Resolves an OIDC provider from its issuer URL via discovery. The discovery document is
 * cached for `ttlMs` and fetched again afterwards, so a provider that changes its endpoints
 * or was not reachable at first is picked up without a restart.
 *
 * @param issuer - The provider's issuer URL
 * @param ttlMs - Cache TTL for the discovery document
 * @returns Everything a sign-in through this provider needs
 * @throws If discovery fails, or the provider publishes no signing keys (`jwks_uri`) — its
 *   ID tokens could then not be validated
 */
export async function resolveOidcProvider(issuer: string, ttlMs?: number): Promise<DiscoveredOidcProvider> {
  // The issuer of a configured provider is the operator's own statement of where it lives.
  const discovery = await getOidcDiscovery(issuer, ttlMs, { trustedIssuer: true });
  const known = resolvedByDocument.get(discovery);
  if (known) return known;

  if (!discovery.jwks_uri) {
    throw new Error(`OIDC discovery for ${issuer} has no jwks_uri — ID tokens of this provider cannot be validated`);
  }
  const resolved: DiscoveredOidcProvider = {
    issuer: discovery.issuer,
    authorizationUrl: discovery.authorization_endpoint,
    tokenUrl: discovery.token_endpoint,
    userinfoUrl: discovery.userinfo_endpoint,
    jwksUri: discovery.jwks_uri,
    idTokenSigningAlgorithms: discovery.id_token_signing_alg_values_supported,
    tokenEndpointAuthMethods: discovery.token_endpoint_auth_methods_supported,
    codeChallengeMethods: discovery.code_challenge_methods_supported,
    issParameterSupported: discovery.authorization_response_iss_parameter_supported === true,
  };
  resolvedByDocument.set(discovery, resolved);
  return resolved;
}

/**
 * Resolves OIDC endpoints for an issuer via the discovery document.
 *
 * Convenience wrapper over {@link getOidcDiscovery} that extracts the endpoint
 * URLs into a flat object. Used internally within `oauth/` to avoid repeating
 * the same field extraction in multiple places.
 *
 * Not exported from the package barrel — internal use only.
 */
export async function resolveOidcEndpoints(
  issuer: string,
  ttlMs?: number,
): Promise<{
  readonly authorizationUrl: string;
  readonly tokenUrl: string;
  readonly userinfoUrl: string | undefined;
  readonly revocationUrl: string | undefined;
}> {
  const discovery = await getOidcDiscovery(issuer, ttlMs);
  return {
    authorizationUrl: discovery.authorization_endpoint,
    tokenUrl: discovery.token_endpoint,
    userinfoUrl: discovery.userinfo_endpoint,
    revocationUrl: discovery.revocation_endpoint,
  };
}
