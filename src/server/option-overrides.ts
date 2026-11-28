/**
 * Programmatic Option → Config Overrides
 *
 * Pure mapping function that bridges programmatic ServerOptions into
 * FrameworkEnvConfig overrides. Extracted from McpServerInstance for
 * testability and to reduce class complexity.
 *
 * @module server/option-overrides
 * @internal
 */

import type {
  BaseHttpTransportOptions,
  ServerOptions,
  SessionConfigOptions,
  TlsConfig,
  TransportOptions,
} from "./server-options.js";
import { isHttpTransport } from "./server-options.js";
import type { FrameworkEnvConfig } from "../config/index.js";
import { mapOptions } from "../config/option-mapping.js";
import type { OptionMapping } from "../config/option-mapping.js";

const HTTP_TRANSPORT_OPTIONS: readonly OptionMapping<BaseHttpTransportOptions>[] = [
  { option: "legacySseEnabled", env: "MCP_LEGACY_SSE_ENABLED" },
  { option: "port", env: "MCP_PORT" },
  { option: "host", env: "MCP_BIND_HOST" },
  { option: "rateLimitMax", env: "MCP_RATE_LIMIT_MAX" },
  { option: "rateLimitWindowMs", env: "MCP_RATE_LIMIT_WINDOW_MS" },
  { option: "trustProxy", env: "MCP_TRUST_PROXY" },
  { option: "stateless", env: "MCP_STATELESS" },
  { option: "enableJsonResponse", env: "MCP_JSON_RESPONSE" },
  { option: "corsOrigin", env: "MCP_CORS_ORIGIN" },
  { option: "corsCredentials", env: "MCP_CORS_CREDENTIALS" },
  { option: "helmetHsts", env: "MCP_HELMET_HSTS" },
  { option: "helmetCsp", env: "MCP_HELMET_CSP" },
  { option: "helmetFrameOptions", env: "MCP_HELMET_FRAME_OPTIONS" },
];

const TLS_OPTIONS: readonly OptionMapping<TlsConfig>[] = [
  { option: "certPath", env: "MCP_TLS_CERT_PATH" },
  { option: "keyPath", env: "MCP_TLS_KEY_PATH" },
  { option: "caPath", env: "MCP_TLS_CA_PATH" },
];

const SESSION_OPTIONS: readonly OptionMapping<SessionConfigOptions>[] = [
  { option: "maxSessions", env: "MCP_MAX_SESSIONS" },
  { option: "maxSessionsPerPrincipal", env: "MCP_MAX_SESSIONS_PER_PRINCIPAL" },
  { option: "timeoutMs", env: "MCP_SESSION_TIMEOUT" },
];

/**
 * Maps programmatic server options to config override entries.
 *
 * This is a pure function — it reads `currentConfig` only to check
 * whether OTEL_SERVICE_NAME is already set (avoiding accidental override).
 *
 * @param options - The server options from createServer() or McpServerBuilder
 * @param currentConfig - The current resolved framework config
 * @returns Partial config overrides to apply (empty object if none)
 * @internal
 */
export function mapServerOptionsToOverrides(
  options: ServerOptions,
  currentConfig: FrameworkEnvConfig,
): Partial<FrameworkEnvConfig> {
  const { transport } = options;

  return {
    // Always bridge version — createServer({ version }) is the canonical source
    VERSION: options.version,

    // Bridge transport mode → MCP_TRANSPORT so logger, middleware, and session
    // management know the active transport from the start.
    ...(transport && { MCP_TRANSPORT: transport.mode }),

    // Bridge server name as OTEL service name default.
    // The MCP server name is the natural default — env var or config file
    // can override it for deployment-specific naming (e.g. 'my-app-prod').
    ...(options.name && !currentConfig.OTEL_SERVICE_NAME && { OTEL_SERVICE_NAME: options.name }),

    ...(transport && isHttpTransport(transport) && mapOptions(transport, HTTP_TRANSPORT_OPTIONS)),
    ...(transport?.mode === "https" && mapOptions(transport.tls, TLS_OPTIONS)),
    ...mapOptions(options.session, SESSION_OPTIONS),
  };
}

/**
 * How HTTP requests are served: the programmatic option, then `MCP_STATELESS` /
 * `[transport].stateless` (likewise for JSON responses). The server's handlers and the sessions
 * it builds have to agree on this, or a stateless handler serves sessions built as stateful.
 *
 * @returns The modes, `undefined` outside HTTP
 * @internal
 */
export function resolveHttpModes(
  transport: TransportOptions,
  config: Pick<FrameworkEnvConfig, "MCP_STATELESS" | "MCP_JSON_RESPONSE">,
): { readonly stateless: boolean | undefined; readonly jsonResponse: boolean | undefined } {
  if (!isHttpTransport(transport)) return { stateless: undefined, jsonResponse: undefined };
  return {
    stateless: transport.stateless ?? config.MCP_STATELESS,
    jsonResponse: transport.enableJsonResponse ?? config.MCP_JSON_RESPONSE,
  };
}
