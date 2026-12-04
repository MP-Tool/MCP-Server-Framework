/**
 * Config File Schema, Types & Mapper
 *
 * This module is the single source of truth for:
 * - Config file types and constants (formats, discovery filenames, result types)
 * - Zod schemas for config file sections
 * - Mapping between nested config file structure and flat `FrameworkEnvConfig`
 *
 * The schema is **lenient** regarding unknown keys: unrecognized
 * fields are silently stripped during validation. The loader
 * detects stripped keys and emits warnings so typos are visible
 * without crashing the server.
 *
 * All fields are optional — you only configure what you need.
 *
 * Intentionally excluded from config file support:
 * - `MCP_CONFIG_FILE_PATH` — meta-config (chicken-egg problem)
 * - `NODE_ENV` — runtime concern, not file-config
 * - `VERSION` — build/deployment concern
 *
 * @module config/file/schema
 */

import { z } from "zod";
import type { FrameworkEnvConfig } from "../env.js";
import { mapOptions } from "../option-mapping.js";
import type { OptionMapping } from "../option-mapping.js";
import {
  splitCommaSeparated,
  BYTE_SIZE_REGEX,
  parseByteSize,
  parseDuration,
  DURATION_REGEX,
} from "../../utils/string-helpers.js";
import { caseInsensitiveEnum } from "../../utils/zod-helpers.js";

// ============================================================================
// Types & Constants
// ============================================================================

/** Supported config file formats */
export type ConfigFileFormat = "toml" | "yaml" | "json";

/**
 * Config file names for auto-discovery (ordered by priority).
 *
 * The first file found in `process.cwd()` wins.
 * TOML is preferred over YAML since it's more explicit for server configuration.
 * JSON has lowest priority since it doesn't support comments.
 */
export const DISCOVERY_FILENAMES = ["config.toml", "config.yaml", "config.yml", "config.json"] as const;

/**
 * Environment variable to explicitly specify a config file path.
 *
 * When set, auto-discovery is skipped and this path is used directly.
 * A missing file is only a warning, an invalid file aborts the start.
 *
 * This is a meta-config variable and intentionally NOT part of `FrameworkEnvConfig`.
 */
export const CONFIG_FILE_ENV_VAR = "MCP_CONFIG_FILE_PATH" as const;

/**
 * Environment variable that switches auto-discovery off (`false`, `0`, `no`, `off`).
 *
 * For a server that is started in someone else's directory — by an agent or a gateway, whose own
 * `config.yaml` lies there. `MCP_CONFIG_FILE_PATH` still applies. Unset or empty means on.
 *
 * Like {@link CONFIG_FILE_ENV_VAR}, a meta-config variable and NOT part of `FrameworkEnvConfig`.
 */
export const CONFIG_DISCOVERY_ENV_VAR = "MCP_CONFIG_DISCOVERY" as const;

/**
 * Maps file extensions to their format.
 *
 * Frozen at runtime to prevent
 * accidental mutation of framework constants.
 */
export const EXTENSION_FORMAT_MAP: Readonly<Record<string, ConfigFileFormat>> = Object.freeze({
  ".toml": "toml",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".json": "json",
});

/**
 * Result of loading and parsing a config file.
 *
 * Contains the overrides to apply to `FrameworkEnvConfig` and metadata
 * about the source file (for logging after logger initialization).
 */
export interface ConfigFileResult {
  /** Partial overrides to merge into the framework config */
  readonly overrides: Partial<FrameworkEnvConfig>;
  /** Absolute path to the config file that was loaded */
  readonly sourcePath: string;
  /**
   * The server may start without this file if it turns out invalid: it was found by auto-discovery
   * rather than set via `MCP_CONFIG_FILE_PATH`, and sets no protective part (`[auth]`, `[security]`,
   * the audit trail, or a consumer section registered as protective).
   */
  readonly discardable: boolean;
  /** Format of the loaded file */
  readonly format: ConfigFileFormat;
  /**
   * The parsed `[auth]` section, retained verbatim because its nested `providers`
   * table cannot be flattened into the env-style `overrides`. Consumed by
   * `resolveAuthConfig()`. `undefined` when the file has no `[auth]` section.
   */
  readonly rawAuth?: AuthSectionData | undefined;
}

// ============================================================================
// Section Schemas
// ============================================================================

const transportSection = z
  .strictObject({
    /** Transport mode: 'stdio', 'http', or 'https' */
    mode: caseInsensitiveEnum(["stdio", "http", "https"]),
    /** Port to listen on */
    port: z.number().int().min(1).max(65535),
    /** Host to bind to */
    host: z.string().min(1),
    /** Public base URL behind a proxy/domain (e.g. 'https://mcp.example.com', or with a path 'https://mcp.example.com/app/client'). Env: MCP_BASE_URL */
    base_url: z.url(),
    /** Enable SSE transport (legacy protocol 2024-11-05) */
    sse_enabled: z.boolean(),
    /** Operate in stateless mode (no session IDs) */
    stateless: z.boolean(),
    /** Prefer JSON responses over SSE for simple request-response (default: false) */
    json_response: z.boolean(),
    /** TLS configuration (required when mode is 'https') */
    tls: z
      .strictObject({
        /** Path to TLS certificate file (PEM) */
        cert_path: z.string().min(1),
        /** Path to TLS private key file (PEM) */
        key_path: z.string().min(1),
        /** Path to CA certificate file (PEM, optional) */
        ca_path: z.string().min(1),
      })
      .partial()
      .optional(),
  })
  .partial();

const securitySection = z
  .strictObject({
    /** Allowed hosts for DNS rebinding protection */
    allowed_hosts: z.array(z.string().min(1)),
    /** Maximum requests per rate limit window */
    rate_limit_max: z.number().int().min(100),
    /** Rate limit window as duration (e.g. '15m', '1h') or milliseconds (number) */
    rate_limit_window: z.union([z.number().int().min(1000), z.string().regex(DURATION_REGEX)]),
    /**
     * Trust proxy setting for Express.
     * Values: hop count (number ≥ 1), or string (IP/CIDR/keyword/hostname).
     * @see https://expressjs.com/en/guide/behind-proxies.html
     */
    trust_proxy: z.union([z.number().int().min(1), z.string().min(1)]),
    /** CORS allowed origins (array of origin strings). Unset = CORS disabled. */
    cors_origin: z.array(z.string().min(1)),
    /** Allow credentials in CORS requests */
    cors_credentials: z.boolean(),
    /** Enable HSTS header */
    helmet_hsts: z.boolean(),
    /** Content Security Policy: custom string, or 'false' to disable */
    helmet_csp: z.string().min(1),
    /** X-Frame-Options: DENY or SAMEORIGIN */
    helmet_frame_options: caseInsensitiveEnum(["DENY", "SAMEORIGIN"]),
    /** Maximum request body size for express.json() (e.g. '1mb', '500kb') */
    body_size_limit: z.string().regex(BYTE_SIZE_REGEX),
  })
  .partial();

const sessionSection = z
  .strictObject({
    /** Maximum total concurrent sessions across all transports */
    max_sessions: z.number().int().min(1),
    /** Maximum concurrent Streamable HTTP sessions */
    max_streamable_http_sessions: z.number().int().min(1),
    /** Maximum concurrent sessions of one authenticated principal */
    max_sessions_per_principal: z.number().int().min(1),
    /** Maximum concurrent SSE sessions */
    max_sse_sessions: z.number().int().min(1),
    /** Idle timeout as duration ('30m', '24h') or milliseconds, at least one minute. Env: MCP_SESSION_TIMEOUT */
    session_timeout: z.union([
      z.number().int().min(60_000, "must be at least one minute; give a unit, such as 30m or 24h"),
      z.string().regex(DURATION_REGEX),
    ]),
  })
  .partial();

const loggingSection = z
  .strictObject({
    /** Log level */
    level: caseInsensitiveEnum(["trace", "debug", "info", "warn", "error"]),
    /** Log format */
    format: caseInsensitiveEnum(["text", "json"]),
    /** Include RFC 3339 timestamps in text log output */
    timestamp: z.boolean(),
    /** Include component name in text log output */
    component: z.boolean(),
    /** Directory for log files */
    log_dir: z.string().min(1),
    /** Path to a dedicated audit-log file (JSON Lines), parallel to normal logs */
    audit_file: z.string().min(1),
    /** Per-tool-call audit request/result depth (scrubbed): 'off' | 'summary' | 'full' */
    audit_tool_io: caseInsensitiveEnum(["off", "summary", "full"]),
    /** Maximum log file size before rotation (e.g. "10mb", "500kb") */
    max_file_size: z.string().regex(BYTE_SIZE_REGEX),
    /** Maximum number of rotated log files to keep */
    max_files: z.number().int().min(1).max(100),
    /** Log file retention in days. Files older than this are deleted. 0 = disabled. */
    retention_days: z.number().int().min(0),
  })
  .partial();

const telemetrySection = z
  .strictObject({
    /** Enable OpenTelemetry */
    enabled: z.boolean(),
    /** Service name for OTEL */
    service_name: z.string().min(1),
    /** OTLP exporter endpoint URL (e.g. http://localhost:4318) */
    exporter_endpoint: z.url(),
    /** Trace exporter: otlp, console, none */
    traces_exporter: z.string().min(1),
    /** Log exporter: otlp, console, none (default: 'none' — framework has its own logger) */
    logs_exporter: z.string().min(1),
    /** SDK diagnostic log level: NONE, ERROR, WARN, INFO, DEBUG, VERBOSE, ALL */
    log_level: z.string().min(1),
    /** Periodic metric export interval as duration (e.g. '60s', '5m') or milliseconds (number) */
    metric_export_interval: z.union([z.number().int().positive(), z.string().regex(DURATION_REGEX)]),
    /**
     * Metric exporters (comma-separated): otlp, prometheus, console, none.
     * Default: 'prometheus'
     */
    metrics_exporter: z.string().min(1),
  })
  .partial();

/**
 * One upstream OAuth provider entry under `[auth.providers.<name>]`.
 *
 * Generic across MCP servers. The table key (e.g. `google`, `github`, `acme`) is the
 * routing name; `type` may be omitted when the key is a known preset. Accepts both the
 * `id`/`secret` aliases (mirroring some IdP configs) and `client_id`/`client_secret`.
 */
const authProviderSection = z
  .strictObject({
    /** Whether this provider is active. Defaults to true when omitted. */
    enabled: z.boolean(),
    /** Provider kind. Inferred from the table key when omitted (`google`/`github` presets, else `oidc`). */
    type: caseInsensitiveEnum(["google", "github", "oidc"]),
    /** OAuth client ID (alias of `client_id`). */
    id: z.string().min(1),
    /** OAuth client ID. */
    client_id: z.string().min(1),
    /** OAuth client secret (alias of `secret`). */
    client_secret: z.string().min(1),
    /** OAuth client secret. */
    secret: z.string().min(1),
    /** Path to a file containing the client secret (Docker secrets). */
    secret_file: z.string().min(1),
    /** OIDC issuer URL (required for `oidc`; optional override for `google`). */
    issuer: z.url(),
    /** Requested upstream scopes. */
    scopes: z.array(z.string().min(1)),
    /** Address browsers reach the provider at, when it differs from `issuer` (scheme, host, port). */
    redirect_host: z.url(),
    /** Label of this provider's button on the login page. */
    display_name: z.string().min(1),
    /** MCP scopes granted to everyone who signs in through this provider, unless the server decides per user. */
    granted_scopes: z.array(z.string().min(1)),
  })
  .partial();

/**
 * One pre-registered OAuth client under `[auth.clients.<id>]` — a machine client that
 * authenticates with the `client_credentials` grant. The table key is the `client_id`.
 */
const authClientSection = z
  .strictObject({
    /** Whether this client is active. Defaults to true when omitted. */
    enabled: z.boolean(),
    /** Client secret (at least 32 characters). Prefer `secret_file`. */
    secret: z.string().min(1),
    /** Path to a file containing the client secret (Docker secrets). */
    secret_file: z.string().min(1),
    /** Public key (PEM or JWK) for authentication with a signed assertion (`private_key_jwt`). */
    public_key: z.string().min(1),
    /** Path to a file containing the public key (PEM or JWK). */
    public_key_file: z.string().min(1),
    /** Upper bound for the scopes this client can obtain. Omit for no bound. */
    scopes: z.array(z.string().min(1)),
    /** Free-form description, shown in logs and audit entries. */
    description: z.string(),
  })
  .partial();

const authSection = z
  .strictObject({
    /** Master switch for MCP-server user authentication. */
    enabled: z.boolean(),
    /** Upstream OAuth providers, keyed by routing name (`[auth.providers.<name>]`). */
    providers: z.record(z.string(), authProviderSection),
    /** Pre-registered `client_credentials` clients, keyed by client id (`[auth.clients.<id>]`). */
    clients: z.record(z.string(), authClientSection),
    /** Required OAuth scopes for the /mcp endpoint (array of scope strings) */
    required_scopes: z.array(z.string().min(1)),
    /** Access token lifetime as duration ('1h', '15m') or milliseconds. Env: MCP_AUTH_ACCESS_TOKEN_TTL */
    access_token_ttl: z.union([z.number().int().min(10_000), z.string().regex(DURATION_REGEX)]),
    /** Refresh token lifetime as duration ('30d') or milliseconds. Env: MCP_AUTH_REFRESH_TOKEN_TTL */
    refresh_token_ttl: z.union([z.number().int().min(60_000), z.string().regex(DURATION_REGEX)]),
    /** Opt-in for header-based API-key authentication. Env: MCP_AUTH_API_KEY_HEADER */
    api_key_header: z.boolean(),
    /** Clients that identify themselves by URL (metadata documents). Env: MCP_AUTH_CLIENT_METADATA */
    client_metadata: z.boolean(),
    /** Hosts such documents are accepted from; omit for any. Env: MCP_AUTH_CLIENT_METADATA_HOSTS */
    client_metadata_hosts: z.array(z.string().min(1)),
    /** Private-use redirect schemes accepted beyond reverse-domain ones. Env: MCP_AUTH_REDIRECT_SCHEMES */
    redirect_schemes: z.array(z.string().min(1)),
    /** Tokens bound to a key of the client (DPoP). Env: MCP_AUTH_DPOP */
    dpop: z.boolean(),
  })
  .partial();

/** Parsed `[auth]` section, retained for {@link ConfigFileResult.rawAuth}. */
export type AuthSectionData = z.infer<typeof authSection>;

// ============================================================================
// Root Schema
// ============================================================================

/**
 * Map of section names to their Zod schemas.
 *
 * Used by the loader to derive known section names and keys
 * instead of maintaining a manual duplicate list.
 *
 * Also the single source of truth for `configFileSchema` — the root
 * schema is derived from this map via `z.object(…).partial()`.
 *
 * @internal
 */
export const CONFIG_FILE_SECTIONS = Object.freeze({
  transport: transportSection,
  security: securitySection,
  session: sessionSection,
  logging: loggingSection,
  telemetry: telemetrySection,
  auth: authSection,
}) satisfies Readonly<Record<string, z.ZodType>>;

/**
 * Config file root schema.
 *
 * Nested, section-based structure that maps to `FrameworkEnvConfig`.
 * Stripping unknown keys here is what lets registered consumer sections pass; the loader
 * reports sections nobody knows. The sections themselves are strict at every depth. *
 * Derived from `CONFIG_FILE_SECTIONS` to avoid duplicate
 * section listings (DRY).
 *
 * @example TOML
 * ```toml
 * [transport]
 * mode = "http"
 * port = 3000
 *
 * [logging]
 * level = "debug"
 * format = "json"
 * ```
 *
 * @example YAML
 * ```yaml
 * transport:
 *   mode: http
 *   port: 3000
 * logging:
 *   level: debug
 * ```
 */
export const configFileSchema = z.object(CONFIG_FILE_SECTIONS).partial();

/** Validated config file type */
export type ConfigFileData = z.infer<typeof configFileSchema>;

// ============================================================================
// Mapper
// ============================================================================

type Section<TName extends keyof ConfigFileData> = NonNullable<ConfigFileData[TName]>;

const durationMs = (value: string | number): number => parseDuration(String(value));

const TRANSPORT_OPTIONS: readonly OptionMapping<Section<"transport">>[] = [
  { option: "mode", env: "MCP_TRANSPORT" },
  { option: "port", env: "MCP_PORT" },
  { option: "host", env: "MCP_BIND_HOST" },
  { option: "base_url", env: "MCP_BASE_URL" },
  { option: "sse_enabled", env: "MCP_LEGACY_SSE_ENABLED" },
  { option: "stateless", env: "MCP_STATELESS" },
  { option: "json_response", env: "MCP_JSON_RESPONSE" },
];

const TLS_OPTIONS: readonly OptionMapping<NonNullable<Section<"transport">["tls"]>>[] = [
  { option: "cert_path", env: "MCP_TLS_CERT_PATH" },
  { option: "key_path", env: "MCP_TLS_KEY_PATH" },
  { option: "ca_path", env: "MCP_TLS_CA_PATH" },
];

const SECURITY_OPTIONS: readonly OptionMapping<Section<"security">>[] = [
  { option: "allowed_hosts", env: "MCP_ALLOWED_HOSTS" },
  { option: "rate_limit_max", env: "MCP_RATE_LIMIT_MAX" },
  { option: "rate_limit_window", env: "MCP_RATE_LIMIT_WINDOW_MS", transform: durationMs },
  { option: "trust_proxy", env: "MCP_TRUST_PROXY", transform: String },
  { option: "cors_origin", env: "MCP_CORS_ORIGIN" },
  { option: "cors_credentials", env: "MCP_CORS_CREDENTIALS" },
  { option: "helmet_hsts", env: "MCP_HELMET_HSTS" },
  { option: "helmet_csp", env: "MCP_HELMET_CSP" },
  { option: "helmet_frame_options", env: "MCP_HELMET_FRAME_OPTIONS" },
  { option: "body_size_limit", env: "MCP_BODY_SIZE_LIMIT" },
];

const SESSION_OPTIONS: readonly OptionMapping<Section<"session">>[] = [
  { option: "max_sessions", env: "MCP_MAX_SESSIONS" },
  { option: "max_sessions_per_principal", env: "MCP_MAX_SESSIONS_PER_PRINCIPAL" },
  { option: "max_streamable_http_sessions", env: "MCP_MAX_STREAMABLE_HTTP_SESSIONS" },
  { option: "max_sse_sessions", env: "MCP_MAX_SSE_SESSIONS" },
  { option: "session_timeout", env: "MCP_SESSION_TIMEOUT", transform: durationMs },
];

const LOGGING_OPTIONS: readonly OptionMapping<Section<"logging">>[] = [
  { option: "level", env: "LOG_LEVEL" },
  { option: "format", env: "LOG_FORMAT" },
  { option: "timestamp", env: "LOG_TIMESTAMP" },
  { option: "component", env: "LOG_COMPONENT" },
  { option: "log_dir", env: "LOG_DIR" },
  { option: "audit_file", env: "LOG_AUDIT_FILE" },
  { option: "audit_tool_io", env: "LOG_AUDIT_TOOL_IO" },
  { option: "max_file_size", env: "LOG_MAX_FILE_SIZE", transform: parseByteSize },
  { option: "max_files", env: "LOG_MAX_FILES" },
  { option: "retention_days", env: "LOG_RETENTION_DAYS" },
];

const TELEMETRY_OPTIONS: readonly OptionMapping<Section<"telemetry">>[] = [
  { option: "enabled", env: "OTEL_ENABLED" },
  { option: "service_name", env: "OTEL_SERVICE_NAME" },
  { option: "exporter_endpoint", env: "OTEL_EXPORTER_OTLP_ENDPOINT" },
  { option: "traces_exporter", env: "OTEL_TRACES_EXPORTER" },
  { option: "logs_exporter", env: "OTEL_LOGS_EXPORTER" },
  { option: "log_level", env: "OTEL_LOG_LEVEL" },
  { option: "metric_export_interval", env: "OTEL_METRIC_EXPORT_INTERVAL", transform: durationMs },
  {
    // Config file stores single string, env.ts expects string[] after transform
    option: "metrics_exporter",
    env: "OTEL_METRICS_EXPORTER",
    transform: (value) => splitCommaSeparated(value, { lowercase: true }),
  },
];

const AUTH_OPTIONS: readonly OptionMapping<Section<"auth">>[] = [
  { option: "required_scopes", env: "MCP_AUTH_REQUIRED_SCOPES" },
  { option: "access_token_ttl", env: "MCP_AUTH_ACCESS_TOKEN_TTL", transform: durationMs },
  { option: "refresh_token_ttl", env: "MCP_AUTH_REFRESH_TOKEN_TTL", transform: durationMs },
  { option: "api_key_header", env: "MCP_AUTH_API_KEY_HEADER" },
  { option: "client_metadata", env: "MCP_AUTH_CLIENT_METADATA" },
  { option: "client_metadata_hosts", env: "MCP_AUTH_CLIENT_METADATA_HOSTS" },
  { option: "redirect_schemes", env: "MCP_AUTH_REDIRECT_SCHEMES" },
  { option: "dpop", env: "MCP_AUTH_DPOP" },
];

/**
 * Map validated config file data to `FrameworkEnvConfig` overrides.
 *
 * Only explicitly defined values become overrides — `undefined` fields
 * are omitted so they don't clobber environment-based defaults.
 *
 * The tables above are flat and explicit: each config file key maps to exactly
 * one `FrameworkEnvConfig` key. No implicit behavior, no magic.
 *
 * @param config - Validated config file data
 * @returns Partial overrides for `FrameworkEnvConfig`
 */
export function mapConfigToOverrides(config: ConfigFileData): Partial<FrameworkEnvConfig> {
  return {
    ...mapOptions(config.transport, TRANSPORT_OPTIONS),
    ...mapOptions(config.transport?.tls, TLS_OPTIONS),
    ...mapOptions(config.security, SECURITY_OPTIONS),
    ...mapOptions(config.session, SESSION_OPTIONS),
    ...mapOptions(config.logging, LOGGING_OPTIONS),
    ...mapOptions(config.telemetry, TELEMETRY_OPTIONS),
    ...mapOptions(config.auth, AUTH_OPTIONS),
  };
}

// ============================================================================
// Reverse Mapper (Typed → String Env Keys)
// ============================================================================

/**
 * Serialize typed config overrides back to string key-value pairs.
 *
 * This is the reverse of what Zod coercion does. It converts typed
 * `Partial<FrameworkEnvConfig>` values back to the string format that
 * `parseFrameworkEnv()` expects, so config-file values can be merged
 * into the env source dict alongside `.env` and `process.env` entries.
 *
 * Used by `initializeConfig()` to implement 12-Factor priority:
 * `{ ...dotenvValues, ...mapConfigToEnvKeys(fileOverrides), ...process.env }`
 *
 * @param overrides - Typed config overrides from `mapConfigToOverrides()`
 * @returns String key-value pairs suitable for Zod env parsing
 */
export function mapConfigToEnvKeys(overrides: Partial<FrameworkEnvConfig>): Record<string, string> {
  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;

    if (Array.isArray(value)) {
      // string[] → comma-separated string (e.g., OTEL_METRICS_EXPORTER)
      result[key] = value.join(",");
    } else {
      // string | number | boolean → String()
      result[key] = String(value);
    }
  }

  return result;
}
