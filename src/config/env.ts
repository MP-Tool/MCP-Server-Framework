/**
 * Framework Environment Configuration
 *
 * Environment variables for the generic MCP server framework.
 * These settings are NOT application-specific and apply to any MCP server
 * built with this framework.
 *
 * @module config/env
 */

import { z } from "zod";
import {
  booleanFromEnv,
  optionalBooleanFromEnv,
  optionalCommaSeparatedList,
  commaSeparatedList,
  byteSizeSchema,
  durationSchema,
  optionalDurationSchema,
  caseInsensitiveEnum,
} from "../utils/zod-helpers.js";
import { BYTE_SIZE_REGEX, stripTrailingSlashes } from "../utils/string-helpers.js";
// Safe direction: `errors/` imports nothing from `config/`, so this cannot recreate the
// circular-import TDZ crash that once broke startup.
import { ConfigurationError } from "../errors/index.js";
import { readFileSync, accessSync, constants as fsConstants } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// ============================================================================
// Version Resolution
// ============================================================================

/** Path to baked-in VERSION file (created during Docker build) */
const VERSION_FILE_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "VERSION");

/**
 * Resolve application version from available sources.
 *
 * Single Source of Truth: package.json
 *
 * Resolution:
 * - Docker: Reads from build/VERSION (baked in from package.json during build)
 * - npm run: Uses npm_package_version (injected by npm from package.json)
 *
 * @returns Version string or 'unknown' if resolution fails
 */
function resolveVersion(): string {
  // Docker: VERSION file is baked in during build
  try {
    return readFileSync(VERSION_FILE_PATH, "utf-8").trim();
  } catch (_: unknown) {
    // Not running in Docker container — VERSION file doesn't exist
  }

  // npm run: npm injects version from package.json
  return process.env.npm_package_version ?? "unknown";
}

/** Cached version - resolved once at module load */
const VERSION = resolveVersion();

// ============================================================================
// Schema Definition
// ============================================================================

/**
 * Framework environment schema - application-agnostic settings.
 *
 * Includes:
 * - Application metadata (version, environment)
 * - MCP Transport settings (host, port, transport mode)
 * - Security settings (DNS rebinding protection, rate limiting)
 * - Logging configuration
 * - OpenTelemetry settings
 */
export const frameworkEnvSchema = z
  .object({
    // ==========================================================================
    // Application Metadata
    // ==========================================================================

    /**
     * Application version (resolved at module load).
     *
     * Source of Truth: package.json
     * - Docker: build/VERSION file (baked in during build)
     * - npm run: npm_package_version environment variable
     */
    VERSION: z.string().default(VERSION),

    /** Node environment (development, production, test) */
    NODE_ENV: caseInsensitiveEnum(["development", "production", "test"]).default("development"),

    // ==========================================================================
    // MCP Transport Settings
    // ==========================================================================

    /** Host to bind the MCP server to (default: 127.0.0.1) */
    MCP_BIND_HOST: z.string().min(1).default("127.0.0.1"),

    /** Port to listen on (default: 8000) */
    MCP_PORT: z.coerce.number().int().min(1).max(65535).default(8000),

    /** Transport mode: 'stdio' for CLI, 'http' for HTTP, 'https' for HTTPS with TLS (default: stdio) */
    MCP_TRANSPORT: caseInsensitiveEnum(["stdio", "http", "https"]).default("stdio"),

    /**
     * Public base URL of this server (scheme + host + optional port and path), e.g.
     * `https://mcp.example.com`. Set this when the server runs behind a reverse
     * proxy or on a public domain so the URL it advertises to clients is the
     * externally reachable one — not the internal bind host/port.
     *
     * When set it drives, in one place:
     * - the OAuth `serverUrl` / `issuerUrl` and redirect URLs (via `deriveServerBaseUrl()`),
     * - the RFC 9728 Protected Resource Metadata URL (`{origin}/.well-known/oauth-protected-resource{path}/mcp`),
     * - the DNS-rebinding allowed-hosts list (its host is trusted automatically),
     * - with a path (`https://mcp.example.com/app/client`), where the MCP and OAuth routes are
     *   mounted: below that path, which the proxy passes on unchanged. Health and metrics stay
     *   at the root.
     *
     * When unset, the base URL is derived from `MCP_TRANSPORT` + `MCP_BIND_HOST` + `MCP_PORT`.
     *
     * @example 'https://mcp.example.com'
     */
    MCP_BASE_URL: z.url().transform(stripTrailingSlashes).optional(),

    /**
     * Enable Legacy SSE Transport (deprecated HTTP+SSE from protocol 2024-11-05)
     * Default: false (only Streamable HTTP Transport enabled)
     * Set to 'true' to enable backwards compatibility with older MCP clients
     */
    MCP_LEGACY_SSE_ENABLED: booleanFromEnv(false),

    /**
     * Operate in stateless mode (no session IDs).
     *
     * Each request gets a fresh McpSession and SDK transport.
     * No Mcp-Session-Id headers are set. GET and DELETE return 405.
     *
     * @default false (stateful mode)
     */
    MCP_STATELESS: booleanFromEnv(false),

    /**
     * Prefer JSON responses over SSE streams for simple request-response.
     *
     * When enabled, the SDK returns `application/json` for non-streaming
     * responses (e.g. tools/list, resources/list) instead of wrapping them
     * in a `text/event-stream` SSE envelope.
     *
     * **Warning**: JSON mode silently drops all in-flight notifications
     * (progress, logging) because the SDK response stream has no SSE
     * controller. Only the final tool result reaches the client.
     * Enable only if your server never sends progress or log notifications.
     *
     * @default false (SSE streaming — supports progress and notifications)
     */
    MCP_JSON_RESPONSE: booleanFromEnv(false),

    // ==========================================================================
    // TLS Configuration (HTTPS mode)
    // ==========================================================================

    /** Path to TLS certificate file (PEM format). Required when MCP_TRANSPORT='https'. */
    MCP_TLS_CERT_PATH: z.string().min(1).optional(),

    /** Path to TLS private key file (PEM format). Required when MCP_TRANSPORT='https'. */
    MCP_TLS_KEY_PATH: z.string().min(1).optional(),

    /** Path to CA certificate file (PEM format). Optional for custom CA chains. */
    MCP_TLS_CA_PATH: z.string().min(1).optional(),

    // ==========================================================================
    // Security Settings
    // ==========================================================================

    /** Allowed hosts for DNS rebinding protection (comma-separated) */
    MCP_ALLOWED_HOSTS: optionalCommaSeparatedList(),

    /** Rate limit window duration (default: '15m' = 900000ms). Accepts human-readable durations like '15m', '1h', '30s'. */
    MCP_RATE_LIMIT_WINDOW_MS: durationSchema("15m").pipe(z.number().int().min(1000)),

    /** Maximum requests per rate limit window (default: 1000) */
    MCP_RATE_LIMIT_MAX: z.coerce.number().int().min(100).default(1000),

    /**
     * Maximum request body size for `express.json()` middleware.
     *
     * Accepts Express size strings (e.g. `'1mb'`, `'500kb'`, `'2mb'`)
     * or plain byte counts (e.g. `'1048576'`).
     *
     * Validated against the `bytes` library format used by Express/body-parser.
     * Invalid values are rejected at config time to prevent silent limit bypass.
     *
     * @default '1mb'
     */
    MCP_BODY_SIZE_LIMIT: z
      .string()
      .regex(
        BYTE_SIZE_REGEX,
        'Invalid body size format. Use formats like "1mb", "500kb", "2gb", or a plain byte count like "1048576".',
      )
      .default("1mb"),

    /**
     * Trust proxy setting for Express.
     *
     * Required when running behind a reverse proxy (nginx, Traefik, cloud LB)
     * to correctly resolve client IPs, protocol, and host from proxy headers
     * (`X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host`).
     *
     * Values:
     * - Hop count (`'1'`, `'2'`) — Trust N hops from the front-facing proxy
     * - Express keyword (`'loopback'`, `'linklocal'`, `'uniquelocal'`)
     * - IP address (`'10.0.0.1'`, `'::1'`)
     * - CIDR range (`'10.0.0.0/8'`, `'172.16.0.0/12'`)
     * - DNS hostname (`'proxy.example.com'`) — resolved at startup
     * - Comma-separated list (`'loopback, 10.0.0.1'`)
     *
     * Omit or leave unset to disable trust proxy.
     *
     * @see https://expressjs.com/en/guide/behind-proxies.html
     */
    MCP_TRUST_PROXY: z.string().min(1).optional(),

    /**
     * CORS allowed origins (comma-separated).
     *
     * When set, the CORS middleware is mounted globally and allows requests
     * from the listed origins. When unset, CORS is disabled (no CORS headers).
     *
     * Use `'*'` to allow all origins (not recommended for production).
     *
     * @example 'https://app.example.com,https://admin.example.com'
     */
    MCP_CORS_ORIGIN: optionalCommaSeparatedList(),

    /**
     * Allow credentials in CORS requests (cookies, auth headers).
     *
     * Only effective when MCP_CORS_ORIGIN is set.
     * Cannot be used with `origin: '*'`.
     *
     * @default false
     */
    MCP_CORS_CREDENTIALS: booleanFromEnv(false),

    /**
     * Enable HTTP Strict Transport Security (HSTS) header.
     *
     * When true, Helmet sets `Strict-Transport-Security` with `max-age=15552000`
     * (180 days) and `includeSubDomains`.
     *
     * Tri-state: when unset, HSTS defaults ON if the framework itself terminates TLS
     * (`transport.mode: "https"`) and OFF otherwise (plain HTTP, or HTTPS terminated by a
     * reverse proxy that owns the header). Set explicitly to override either way.
     *
     * @default unset → on for framework-terminated HTTPS, off otherwise
     */
    MCP_HELMET_HSTS: optionalBooleanFromEnv(),

    /**
     * Content Security Policy configuration.
     *
     * - Omit or leave unset: Helmet default CSP applies
     * - `'false'`: Disable CSP entirely
     * - Custom string: directives separated by semicolons (e.g. `"frame-ancestors 'none'"`). Each
     *   replaces Helmet's default directive of the same name; the others keep their defaults.
     */
    MCP_HELMET_CSP: z.string().min(1).optional(),

    /**
     * X-Frame-Options header value.
     *
     * Controls whether the server can be embedded in frames.
     * - `'DENY'`: Never allow framing (most secure)
     * - `'SAMEORIGIN'`: Allow framing from same origin
     *
     * To allow framing from specific origins, use CSP `frame-ancestors`
     * via {@link MCP_HELMET_CSP} instead.
     *
     * @default 'DENY'
     */
    MCP_HELMET_FRAME_OPTIONS: caseInsensitiveEnum(["DENY", "SAMEORIGIN"]).default("DENY"),

    // ==========================================================================
    // Authentication
    // ==========================================================================

    /**
     * Master switch for MCP-server user authentication (see `resolveAuthConfig()`).
     *
     * Tri-state: unset falls through to the config-file `[auth].enabled` flag, then to
     * a consumer-chosen default. Accepts `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`
     * in any case; anything else is a start error, like every boolean env var in this schema.
     *
     * @example 'true'
     */
    MCP_AUTH_ENABLED: optionalBooleanFromEnv(),

    /**
     * Required OAuth scopes for the `/mcp` endpoint (comma-separated).
     *
     * When set, all requests to `/mcp` must carry tokens with these scopes.
     * Per-tool scopes can be configured via `ToolDefinition.auth.requiredScopes`.
     *
     * @example 'mcp:read,mcp:write'
     */
    MCP_AUTH_REQUIRED_SCOPES: optionalCommaSeparatedList(),

    /**
     * Lifetime of the access tokens this server issues for credential logins and the
     * `client_credentials` grant. Accepts durations like `'1h'`, `'15m'` or milliseconds.
     *
     * @default '1h'
     */
    MCP_AUTH_ACCESS_TOKEN_TTL: durationSchema("1h").pipe(z.number().int().min(10_000)),

    /**
     * Lifetime of the refresh tokens this server issues. A refresh token is rotated on every
     * use; this is how long an unused one stays valid. Accepts durations like `'30d'`.
     *
     * @default '30d'
     */
    MCP_AUTH_REFRESH_TOKEN_TTL: durationSchema("30d").pipe(z.number().int().min(60_000)),

    /**
     * Opt-in switch for header-based API-key authentication (see `resolveAuthConfig()`).
     *
     * The framework only resolves the switch; the consumer decides which headers it accepts
     * and passes a `RequestAuthenticator` when it is on.
     *
     * @default false
     */
    MCP_AUTH_API_KEY_HEADER: booleanFromEnv(false),

    /**
     * Shorthand for one pre-registered OAuth client of the `client_credentials` grant — the
     * environment-variable form of an `[auth.clients.<id>]` config-file table.
     *
     * @example 'gateway'
     */
    MCP_AUTH_SERVICE_CLIENT_ID: z.string().min(1).optional(),

    /** Secret of the shorthand client (at least 32 characters). Prefer the `_FILE` variant. */
    MCP_AUTH_SERVICE_CLIENT_SECRET: z.string().min(1).optional(),

    /** Path to a file holding the shorthand client's secret (Docker secrets). */
    MCP_AUTH_SERVICE_CLIENT_SECRET_FILE: z.string().min(1).optional(),

    /**
     * Public key of the shorthand client, for authentication with a signed assertion
     * (`private_key_jwt`) instead of — or next to — a secret: a PEM public key or a JWK.
     * Prefer the `_FILE` variant; in a variable, line breaks may be written as `\n`.
     */
    MCP_AUTH_SERVICE_CLIENT_PUBLIC_KEY: z.string().min(1).optional(),

    /** Path to a file holding the shorthand client's public key (PEM or JWK). */
    MCP_AUTH_SERVICE_CLIENT_PUBLIC_KEY_FILE: z.string().min(1).optional(),

    /** Upper bound for the scopes the shorthand client can obtain (comma-separated). */
    MCP_AUTH_SERVICE_CLIENT_SCOPES: optionalCommaSeparatedList(),

    /**
     * Whether clients may identify themselves by URL (Client ID Metadata Documents): the
     * `client_id` is an `https:` URL and the server fetches the client's metadata from it.
     * Needs outbound HTTPS from the server. Off by default: clients register dynamically.
     *
     * @default false
     */
    MCP_AUTH_CLIENT_METADATA: booleanFromEnv(false),

    /**
     * Hosts from which client metadata documents are accepted (comma-separated; `*.example.com`
     * covers a domain and everything below it). Unset: any host.
     *
     * @example 'claude.ai,vscode.dev'
     */
    MCP_AUTH_CLIENT_METADATA_HOSTS: optionalCommaSeparatedList(),

    /**
     * Private-use redirect URI schemes accepted beyond the reverse-domain ones (RFC 8252 §7.1),
     * comma-separated and without the colon. Native clients such as Claude use short schemes,
     * which RFC 8252 advises against and the MCP authorization specification does not provide
     * for, so they are the operator's call.
     *
     * @example 'claude,cursor,vscode'
     */
    MCP_AUTH_REDIRECT_SCHEMES: optionalCommaSeparatedList(),

    /**
     * Whether clients may have their tokens bound to a key of theirs (DPoP, RFC 9449). It is
     * the client's choice per request; this only decides whether the server offers it.
     *
     * @default false
     */
    MCP_AUTH_DPOP: booleanFromEnv(false),

    /**
     * Shorthand for one OIDC sign-in provider — the environment-variable form of an
     * `[auth.providers.oidc]` config-file table. Takes effect once the issuer, the client id
     * and a secret are set.
     *
     * @example 'https://auth.example.com/application/o/my-app/'
     */
    MCP_AUTH_OIDC_ISSUER: z.url().optional(),

    /**
     * Address under which browsers reach the shorthand provider, when it differs from the
     * issuer this server uses (scheme, host and port only) — e.g. the provider's public
     * name, while `MCP_AUTH_OIDC_ISSUER` is its name inside the container network.
     *
     * @example 'https://sso.example.com'
     */
    MCP_AUTH_OIDC_REDIRECT_HOST: z.url().optional(),

    /** Client id this server is registered with at the shorthand provider. */
    MCP_AUTH_OIDC_CLIENT_ID: z.string().min(1).optional(),

    /** Client secret at the shorthand provider. Prefer the `_FILE` variant. */
    MCP_AUTH_OIDC_CLIENT_SECRET: z.string().min(1).optional(),

    /** Path to a file holding the shorthand provider's client secret (Docker secrets). */
    MCP_AUTH_OIDC_CLIENT_SECRET_FILE: z.string().min(1).optional(),

    /**
     * Label of the shorthand provider's button on the login page.
     *
     * @example 'Authentik'
     */
    MCP_AUTH_OIDC_NAME: z.string().min(1).optional(),

    /** Scopes requested from the shorthand provider (comma-separated). @default openid,email,profile */
    MCP_AUTH_OIDC_SCOPES: optionalCommaSeparatedList(),

    // The RFC 9728 Protected Resource Metadata URL is not a standalone setting: it is
    // derived from the server's base URL (`MCP_BASE_URL` → issuer origin) as
    // `{base}/.well-known/oauth-protected-resource`.

    // ==========================================================================
    // Secret Scrubbing
    // ==========================================================================

    /**
     * Master switch for tool-result secret scrubbing (see `resolveScrubConfig()`).
     *
     * Tri-state: unset falls through to the consumer-provided base config, then to
     * the scrubber's own default (on).
     *
     * @example 'true'
     */
    MCP_SCRUB_ENABLED: optionalBooleanFromEnv(),

    /**
     * Extra sensitive key-name fragments to redact, beyond the built-in blocklist
     * (comma-separated, case-insensitive substring match). Merged with any
     * `additionalKeys` the consumer already declares programmatically.
     *
     * @example 'fernet,x-internal-token'
     */
    MCP_SCRUB_ADDITIONAL_KEYS: optionalCommaSeparatedList(),

    /**
     * Exact key names that must never be redacted by key-based matching, even
     * when they contain a sensitive fragment (comma-separated, case-insensitive).
     * Merged with any `allowKeys` the consumer already declares programmatically.
     *
     * @example 'public_key,is_secret'
     */
    MCP_SCRUB_ALLOW_KEYS: optionalCommaSeparatedList(),

    // ==========================================================================
    // Session Management
    // ==========================================================================

    /** Maximum total concurrent sessions across all transports (default: 200) */
    MCP_MAX_SESSIONS: z.coerce.number().int().min(1).default(200),

    /**
     * Maximum concurrent sessions of one authenticated principal, so that no single caller can
     * use up the global limit. Anonymous sessions have no principal to count them against.
     */
    MCP_MAX_SESSIONS_PER_PRINCIPAL: z.coerce.number().int().min(1).default(50),

    /** Maximum concurrent Streamable HTTP sessions (default: follows MCP_MAX_SESSIONS) */
    MCP_MAX_STREAMABLE_HTTP_SESSIONS: z.coerce.number().int().min(1).optional(),

    /** Maximum concurrent SSE sessions (default: 50, at most MCP_MAX_SESSIONS) */
    MCP_MAX_SSE_SESSIONS: z.coerce.number().int().min(1).optional(),

    /**
     * Idle time after which a session with no request open is closed (default: 30m, at least 1m).
     * Expiry is what clears sessions whose client left without `DELETE`, so it cannot be switched off.
     */
    MCP_SESSION_TIMEOUT: durationSchema("30m").pipe(
      z.number().int().min(60_000, "must be at least one minute; give a unit, such as 30m or 24h"),
    ),

    // ==========================================================================
    // Logging Configuration
    // ==========================================================================

    /** Log level (trace, debug, info, warn, error) */
    LOG_LEVEL: caseInsensitiveEnum(["trace", "debug", "info", "warn", "error"]).default("info"),

    /** Log format (text, json) */
    LOG_FORMAT: caseInsensitiveEnum(["text", "json"]).default("text"),

    /** Include RFC 3339 timestamps in text log output (default: false) */
    LOG_TIMESTAMP: booleanFromEnv(false),

    /** Include component name (e.g. [server-runtime]) in text log output (default: false) */
    LOG_COMPONENT: booleanFromEnv(false),

    /** Directory to store logs (optional) */
    LOG_DIR: z.string().min(1).optional(),

    /**
     * Path to a dedicated audit-log file (JSON Lines), written in parallel to the normal
     * logs and independent of LOG_LEVEL. On by default — when unset, the trail lands in
     * `<LOG_DIR or <cwd>/logs>/audit.log` (see `resolveAuditFilePath` in `logger/audit`).
     */
    LOG_AUDIT_FILE: z.string().min(1).optional(),

    /**
     * How much request/response detail the per-tool-call audit entry records
     * (everything is secret-scrubbed first):
     * - `off` — outcome + affected resources only (no args, no result body).
     * - `summary` (default) — scrubbed request args + a result summary (isError / counts).
     * - `full` — additionally the scrubbed, size-bounded result `structuredContent`.
     */
    LOG_AUDIT_TOOL_IO: caseInsensitiveEnum(["off", "summary", "full"]).default("summary"),

    /**
     * Maximum size of a single log file before rotation.
     *
     * Accepts human-readable size strings (e.g. `'10mb'`, `'500kb'`, `'1gb'`)
     * or plain byte counts (e.g. `'1048576'`). Parsed to bytes at config time.
     *
     * @default '10mb'
     */
    LOG_MAX_FILE_SIZE: byteSizeSchema("10mb").pipe(z.number().int().min(1024)),

    /** Maximum number of rotated log files to keep (default: 3) */
    LOG_MAX_FILES: z.coerce.number().int().min(1).max(100).default(3),

    /** Log file retention in days. Files older than this are deleted. 0 = disabled (default: 0) */
    LOG_RETENTION_DAYS: z.coerce.number().int().min(0).default(0),

    // ==========================================================================
    // OpenTelemetry Configuration
    //
    // Standard OTEL env vars are parsed here so they can also be set via
    // the config file. The SDK and exporters would read these from process.env
    // natively, but routing them through the config system ensures a single
    // source of truth and enables config-file-based setup.
    // See: https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/
    // ==========================================================================

    /** Enable OpenTelemetry (default: false). Master toggle for all OTEL features. */
    OTEL_ENABLED: booleanFromEnv(false),

    /**
     * OpenTelemetry service name.
     *
     * When not set, defaults to the MCP server name from `createServer({ name })`.
     * Can be overridden via env var or config file to distinguish deployments
     * (e.g. 'app-mcp-prod' vs 'app-mcp-staging').
     *
     * Also read natively by the SDK's resource detector via OTEL_SERVICE_NAME.
     */
    OTEL_SERVICE_NAME: z.string().min(1).optional(),

    /**
     * OTLP exporter endpoint URL (e.g. http://localhost:4318).
     *
     * Used by both trace and metric OTLP exporters.
     * Standard OTEL env var — also read natively by exporters,
     * but parsed here to enable config file support.
     */
    OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),

    /**
     * Trace exporter selection.
     *
     * Standard OTEL env var. When set, the framework builds the
     * trace exporter explicitly instead of leaving it to SDK auto-config.
     * Supported: 'otlp' (default), 'console', 'none'.
     */
    OTEL_TRACES_EXPORTER: z.string().min(1).optional(),

    /**
     * Log exporter selection.
     *
     * Standard OTEL env var. Controls whether the NodeSDK auto-configures
     * an OTLP log exporter. The framework uses its own logging system
     * (see {@link Logger | framework logger}), so OTEL log export is disabled
     * by default to prevent unwanted OTLP connections.
     *
     * Supported: 'otlp', 'console', 'none' (default).
     */
    OTEL_LOGS_EXPORTER: z.string().default("none"),

    /**
     * SDK diagnostic log level.
     *
     * Standard OTEL env var. Activates diag logging on the OTEL SDK.
     * Values: 'none', 'error', 'warn', 'info', 'debug', 'verbose', 'all'.
     * Default 'warn', so failing exports reach the log.
     */
    OTEL_LOG_LEVEL: z.string().min(1).max(7).default("warn"),

    /**
     * Periodic metric export interval.
     *
     * Standard OTEL env var name. Controls how often PeriodicExportingMetricReader
     * pushes metrics to the OTLP endpoint or console.
     * Accepts human-readable durations like '60s', '5m', or plain millisecond counts.
     */
    OTEL_METRIC_EXPORT_INTERVAL: optionalDurationSchema(),

    /**
     * Metric exporters to activate (comma-separated).
     *
     * Standard OTEL env var name. Supported values:
     * - `otlp` — Push metrics to OTLP endpoint (reads OTEL_EXPORTER_OTLP_ENDPOINT natively)
     * - `prometheus` — Prometheus scrape endpoint at /metrics on the MCP server
     * - `console` — Log metrics to console (useful for debugging)
     * - `none` — Disable all metric export
     *
     * Default: 'prometheus' (Prometheus scrape endpoint)
     */
    OTEL_METRICS_EXPORTER: commaSeparatedList({ lowercase: true }).prefault("prometheus"),
  })
  .superRefine((data, ctx) => {
    // Validate TLS configuration when HTTPS mode is selected
    // Delegates to the shared constraint validator so the same rules
    // apply regardless of config source (env, file, programmatic).
    const violations = validateConfigConstraints(data);
    for (const violation of violations) {
      ctx.addIssue({
        code: "custom",
        message: violation.message,
        path: [...violation.path],
      });
    }
  });

// ============================================================================
// Cross-Field Validation
// ============================================================================

/**
 * Constraint violation from cross-field validation.
 */
export interface ConfigConstraintViolation {
  readonly message: string;
  readonly path: readonly string[];
}

/**
 * Validate cross-field constraints on the framework configuration.
 *
 * Extracted as a standalone function so it can be called:
 * 1. By the Zod schema's `superRefine` (env-only parsing)
 * 2. By the config cache after merging all sources (env + file + overrides)
 *
 * @param config - The (potentially merged) configuration to validate
 * @returns Array of constraint violations (empty = valid)
 */
export function validateConfigConstraints(
  config: Pick<
    FrameworkEnvConfig,
    | "MCP_TRANSPORT"
    | "MCP_TLS_CERT_PATH"
    | "MCP_TLS_KEY_PATH"
    | "MCP_TLS_CA_PATH"
    | "MCP_MAX_SESSIONS"
    | "MCP_MAX_STREAMABLE_HTTP_SESSIONS"
    | "MCP_MAX_SSE_SESSIONS"
  >,
): ConfigConstraintViolation[] {
  const violations: ConfigConstraintViolation[] = [];

  // TLS constraint: HTTPS requires both cert and key paths
  if (config.MCP_TRANSPORT === "https") {
    if (!config.MCP_TLS_CERT_PATH) {
      violations.push({
        message: 'MCP_TLS_CERT_PATH is required when MCP_TRANSPORT is "https"',
        path: ["MCP_TLS_CERT_PATH"],
      });
    }
    if (!config.MCP_TLS_KEY_PATH) {
      violations.push({
        message: 'MCP_TLS_KEY_PATH is required when MCP_TRANSPORT is "https"',
        path: ["MCP_TLS_KEY_PATH"],
      });
    }

    // Validate TLS file existence and readability when paths are provided
    if (config.MCP_TLS_CERT_PATH) {
      try {
        accessSync(config.MCP_TLS_CERT_PATH, fsConstants.R_OK);
      } catch {
        violations.push({
          message: `TLS certificate file not found or not readable: ${config.MCP_TLS_CERT_PATH}`,
          path: ["MCP_TLS_CERT_PATH"],
        });
      }
    }
    if (config.MCP_TLS_KEY_PATH) {
      try {
        accessSync(config.MCP_TLS_KEY_PATH, fsConstants.R_OK);
      } catch {
        violations.push({
          message: `TLS private key file not found or not readable: ${config.MCP_TLS_KEY_PATH}`,
          path: ["MCP_TLS_KEY_PATH"],
        });
      }
    }
    if (config.MCP_TLS_CA_PATH) {
      try {
        accessSync(config.MCP_TLS_CA_PATH, fsConstants.R_OK);
      } catch {
        violations.push({
          message: `TLS CA certificate file not found or not readable: ${config.MCP_TLS_CA_PATH}`,
          path: ["MCP_TLS_CA_PATH"],
        });
      }
    }
  }

  // Session limits: per-transport caps must not exceed the global cap.
  // Limits are independent — global MCP_MAX_SESSIONS is a first-come-first-served hard cap,
  // while per-transport limits are independent ceilings within that global pool.
  if (
    config.MCP_MAX_STREAMABLE_HTTP_SESSIONS !== undefined &&
    config.MCP_MAX_STREAMABLE_HTTP_SESSIONS > config.MCP_MAX_SESSIONS
  ) {
    violations.push({
      message:
        `MCP_MAX_STREAMABLE_HTTP_SESSIONS (${config.MCP_MAX_STREAMABLE_HTTP_SESSIONS}) ` +
        `exceeds MCP_MAX_SESSIONS (${config.MCP_MAX_SESSIONS})`,
      path: ["MCP_MAX_SESSIONS", "MCP_MAX_STREAMABLE_HTTP_SESSIONS"],
    });
  }
  if (config.MCP_MAX_SSE_SESSIONS !== undefined && config.MCP_MAX_SSE_SESSIONS > config.MCP_MAX_SESSIONS) {
    violations.push({
      message:
        `MCP_MAX_SSE_SESSIONS (${config.MCP_MAX_SSE_SESSIONS}) ` +
        `exceeds MCP_MAX_SESSIONS (${config.MCP_MAX_SESSIONS})`,
      path: ["MCP_MAX_SESSIONS", "MCP_MAX_SSE_SESSIONS"],
    });
  }

  return violations;
}

// ============================================================================
// Derived Settings
// ============================================================================

/** Legacy SSE holds a stream per session, so it stays capped below the global limit by default. */
const DEFAULT_MAX_SSE_SESSIONS = 50;

/**
 * The session limits in effect. A transport limit that is not set follows the global one, so
 * lowering `MCP_MAX_SESSIONS` alone is a valid configuration.
 */
export function resolveSessionLimits(
  config: Pick<
    FrameworkEnvConfig,
    "MCP_MAX_SESSIONS" | "MCP_MAX_SESSIONS_PER_PRINCIPAL" | "MCP_MAX_STREAMABLE_HTTP_SESSIONS" | "MCP_MAX_SSE_SESSIONS"
  >,
): {
  readonly maxSessions: number;
  readonly maxSessionsPerPrincipal: number;
  readonly maxStreamableHttpSessions: number;
  readonly maxSseSessions: number;
} {
  const maxSessions = config.MCP_MAX_SESSIONS;
  return {
    maxSessions,
    maxSessionsPerPrincipal: config.MCP_MAX_SESSIONS_PER_PRINCIPAL,
    maxStreamableHttpSessions: config.MCP_MAX_STREAMABLE_HTTP_SESSIONS ?? maxSessions,
    maxSseSessions: config.MCP_MAX_SSE_SESSIONS ?? Math.min(DEFAULT_MAX_SSE_SESSIONS, maxSessions),
  };
}

/**
 * TLS configuration for HTTPS transport.
 *
 * Certificate files are read from the filesystem at server startup.
 */
export interface TlsConfig {
  /** Path to the TLS certificate file (PEM format) */
  readonly certPath: string;
  /** Path to the TLS private key file (PEM format) */
  readonly keyPath: string;
  /** Optional path to the CA certificate file (PEM format) */
  readonly caPath?: string;
}

/**
 * The TLS configuration from the resolved settings, the one source for an HTTPS server.
 *
 * @returns The configuration, or `undefined` without both paths ({@link validateConfigConstraints}
 * refuses that for HTTPS before a server gets here)
 */
export function resolveTlsConfig(
  config: Partial<Pick<FrameworkEnvConfig, "MCP_TLS_CERT_PATH" | "MCP_TLS_KEY_PATH" | "MCP_TLS_CA_PATH">>,
): TlsConfig | undefined {
  const { MCP_TLS_CERT_PATH: certPath, MCP_TLS_KEY_PATH: keyPath, MCP_TLS_CA_PATH: caPath } = config;
  if (!certPath || !keyPath) return undefined;
  return { certPath, keyPath, ...(caPath && { caPath }) };
}

// ============================================================================
// Type Exports
// ============================================================================

/**
 * Framework environment configuration type.
 */
export type FrameworkEnvConfig = z.infer<typeof frameworkEnvSchema>;

/**
 * Parse and validate an environment source against the framework schema.
 *
 * @param envSource - Key-value object to parse (defaults to `process.env`)
 * @returns Validated framework configuration
 * @internal Used only by config-cache.ts — consumers should use `getFrameworkConfig()`
 */
export function parseFrameworkEnv(envSource: Record<string, string | undefined> = process.env): FrameworkEnvConfig {
  const result = frameworkEnvSchema.safeParse(envSource);
  if (result.success) return result.data;
  // A raw ZodError here escapes as an unhandled rejection during bootstrap and prints a
  // stack trace into node_modules/zod — useless to the operator who mistyped a variable.
  // Every other validation boundary converts first.
  throw ConfigurationError.envValidationFailed(result.error);
}
