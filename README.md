# MCP Server Framework

[![License: LGPL-3.0](https://img.shields.io/badge/License-LGPL--3.0-blue.svg)](LICENSE.txt)
[![Node.js](https://img.shields.io/badge/Node.js-22.23%2B%20%7C%2024.22%2B%20%7C%2026.12%2B-green.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-blue.svg)](https://www.typescriptlang.org/)
[![MCP SDK](https://img.shields.io/badge/MCP_SDK-1.32+-purple.svg)](https://modelcontextprotocol.io/)
[![Express](https://img.shields.io/badge/Express-5.x-lightgrey.svg)](https://expressjs.com/)

A production-ready TypeScript framework for building [Model Context Protocol](https://modelcontextprotocol.io/) servers — born out of the belief that MCP server development shouldn't mean reinventing infrastructure every time.

## Why This Framework?

When I started building an MCP server for [Komodo MCP Server](https://github.com/MP-Tool/komodo-mcp-server), I quickly realized that the MCP SDK gives you protocol handling, but everything around it — transport management, session lifecycle, security middleware, configuration, observability, error handling — you're on your own. Every MCP server project ends up solving the same problems from scratch if you want a flexible, production-ready MCP server.

This framework extracts that infrastructure into a reusable foundation. The goal is simple: **you focus on your API, tools, resources and prompts — the framework handles everything else.**

It's opinionated where it matters (security defaults, structured logging, transport abstraction) and flexible where it should be (pluggable session stores, optional OpenTelemetry, multiple transport modes). Whether you're building a local CLI tool for Claude Desktop or a multi-client HTTP service in Docker — the same `defineTool()` call works everywhere.

## Disclaimer

This framework is a personal project built with best effort and care. AI tools (GitHub Copilot, Claude) were used during development — for code generation, architecture exploration, and documentation. All AI-generated code and documentation has been critically reviewed, tested, and refined by me.

That said: this software is provided **as-is, without warranty of any kind**. See the [license](LICENSE.txt) for the full legal terms. If you find bugs or have ideas, [issues](https://github.com/MP-Tool/mcp-server-framework/issues) and contributions are always welcome.

## License

[LGPL-3.0](LICENSE.txt) — GNU Lesser General Public License v3.0 or later

## Features

### 🔌 Transport & Protocol

- **Multi-Transport** — Stdio, Streamable HTTP (stateful & stateless), SSE (legacy). Same `defineTool()` code works everywhere.
- **HTTPS / TLS** — Native TLS support with configurable cert, key and CA paths, and trust proxy for reverse proxies.
- **Stateless Mode** — Per-request sessions for serverless and edge deployments, zero state overhead.
- **SSE Resumability** — Pluggable `EventStore` interface for resilient SSE stream reconnections.

### 🔐 Authentication & Security

- **OAuth 2.1 / OIDC** — On by default on HTTP. Sign-in through OIDC providers (Keycloak, Auth0, Okta, Entra ID), GitHub or Google, a login of your own, machine clients with `client_credentials`, or your own token verifier. The server issues its own tokens; provider tokens never reach clients.
- **Scope-Based Access Control** — Permission guards (`requireAuth`, `requireScope`, `hasScope`) for fine-grained tool access.
- **Security Middleware Stack** — Helmet headers, DNS rebinding protection, configurable rate limiting, protocol version validation, no compressed request bodies — all enabled by default for HTTP transports.
- **Secret Scrubbing** — secrets redacted from logs and tool output however the text quotes or escapes them: values of sensitive keys in `key=value`, YAML, JSON and URL form, plus JWTs, Bearer/Basic credentials, AWS keys, URL credentials and private keys. CWE-117 log injection guard strips ANSI escapes and neutralizes injection attempts.
- **Tool-Result Redaction** — every tool result passes a central, fail-closed secret-scrub boundary before it reaches the client transcript (default ON, configurable via `scrubToolResults`).

### 🛠️ Developer Experience

- **Type-Safe Factories** — `defineTool()`, `defineResource()`, `defineResourceTemplate()`, `definePrompt()` with full Zod schema validation and auto-completion.
- **MCP Apps** — `defineApp()` combines a tool with a UI resource in one declaration, enabling rich client interfaces via `_meta.ui.resourceUri`.
- **MCP Tasks** *(experimental)* — `defineTask()` for async background work with `tasks/list`, `tasks/get`, `tasks/cancel` protocol support.
- **Zero-Boilerplate** — Auto-registration via global registries. Import a tool file = it's registered. `createServer()` picks it up automatically.
- **Response Helpers** — `text()`, `json()`, `structured()`, `error()`, `image()`, `audio()`, `multi()`, `resourceLink()` — no manual content array assembly.
- **Builder Pattern** — `McpServerBuilder` fluent API for full control: custom providers, lifecycle hooks, explicit wiring.

### 📊 Observability & Operations

- **OpenTelemetry** — Distributed tracing and metrics with zero-cost lazy loading (no overhead when disabled). OTLP and Prometheus export.
- **Structured Logging** — Pipeline-based logger with JSON (ECS) and text formatters, file + console writers, `AsyncLocalStorage` for automatic request context.
- **Dual Logging** — Framework logs go to stderr/files; MCP client notifications go to the connected client via SDK — simultaneously.
- **Health Endpoints** — Kubernetes-ready `/health` (liveness) and `/ready` (readiness with session capacity and your own `health.readinessCheck`).

### ⚙️ Configuration & Session Management

- **12-Factor Config** — Five-level cascade: defaults → `.env` → config file (TOML/YAML/JSON) → environment variables → programmatic overrides.
- **Pluggable Session Store** — `SessionStore` interface with in-memory default, for example to mirror session metadata elsewhere. A session holds its live connection, so it stays with the instance that serves it.
- **Session Lifecycle** — Configurable idle timeouts that spare running calls and open streams, session limits in total, per transport and per principal.
- **Graceful Shutdown** — SIGINT/SIGTERM handling, calls in flight may finish before sessions close, configurable shutdown timeouts.

### 🧩 Error System

- **Typed Error Hierarchy** — `AppError` base with categories: MCP, Session, Transport, Auth, Validation, Configuration, Operation, System.
- **Factory methods on each error class** — Unique IDs, HTTP/JSON-RPC code mappings, recovery hints, and cause chains.

## Quick Start

```typescript
import { createServer, defineTool, text, z } from 'mcp-server-framework';

defineTool({
  name: 'greet',
  description: 'Greet someone',
  input: z.object({ name: z.string() }),
  handler: async ({ name }) => text(`Hello, ${name}!`),
});

const { start } = createServer({
  name: 'my-server',
  version: '1.0.0',
});

await start();
```

That's it. The tool is auto-registered, the server starts on stdio by default.

## Installation

```bash
npm install mcp-server-framework
```

Express, Zod, and the MCP SDK are regular dependencies, installed automatically — HTTP
transport works out of the box (set `MCP_TRANSPORT=http`).

**Use the `z` this package exports.** Tool schemas have to come from the same Zod the framework
and the SDK use. If you install `zod` yourself, it has to be version 4 and resolve to one copy
(`npm ls zod`).

**OpenTelemetry** works without extra steps: its packages are optional dependencies, installed by
default. A stdio-only deployment can skip them with `npm install --omit=optional` to save
~15-20 MB; telemetry degrades gracefully when absent.

**Requirements**: Node.js `^22.23.4`, `^24.22.1` or `>=26.12.1` (older lines lack the Node2Shell
fix; with `engine-strict` set, `npm install` refuses them), TypeScript ≥5.0

## Primary API

### High-Level: `createServer()` + `define*()`

```typescript
import { createServer, defineTool, defineResource, definePrompt, structured, text, z } from 'mcp-server-framework';

// Tools — auto-registered in the global registry
defineTool({
  name: 'health',
  description: 'Check server health',
  input: z.object({}),
  handler: async () => text('OK'),
});

// A tool with an output schema returns structured() or error(), checked at compile time
defineTool({
  name: 'add',
  description: 'Add two numbers',
  input: z.object({ a: z.number(), b: z.number() }),
  output: z.object({ sum: z.number() }),
  handler: async ({ a, b }) => structured({ sum: a + b }),
});
// tools/list sends schemas in portable form: a free-form object (z.record(z.string(), z.unknown()))
// says `additionalProperties: true`, a nullable value (.nullable()) is an `anyOf` of single types.

// Resources — static URI-based content
defineResource({
  uri: 'config://version',
  name: 'version-info',
  description: 'Version of this server',
  mimeType: 'application/json',
  read: async () => JSON.stringify({ version: '1.0.0' }),
});

// Prompts — reusable prompt templates
definePrompt({
  name: 'summarize',
  description: 'Summarize a topic',
  input: z.object({ topic: z.string() }),
  generate: async ({ topic }) => [{ role: 'user', content: `Summarize: ${topic}` }],
});

// Start the server
const { start } = createServer({
  name: 'my-server',
  version: '1.0.0',
});
await start();
```

### Advanced: `McpServerBuilder`

For full control over server composition:

```typescript
import { McpServerBuilder, globalToolRegistry, globalResourceRegistry } from 'mcp-server-framework';

const server = new McpServerBuilder()
  .withOptions({
    name: 'advanced-server',
    version: '1.0.0',
    transport: { mode: 'http', port: 8000 },
    lifecycle: {
      onStarted: () => console.log('Server ready'),
    },
  })
  .withToolProvider(globalToolRegistry)
  .withResourceProvider(globalResourceRegistry)
  .build();

await server.start();
```

## Definition Helpers

| Function | Description | Auto-Registration |
|----------|-------------|-------------------|
| `defineTool()` | MCP Tool with Zod schema and handler | `globalToolRegistry` |
| `defineResource()` | Static MCP Resource (URI-based) | `globalResourceRegistry` |
| `defineResourceTemplate()` | URI-template Resource with parameters | `globalResourceRegistry` |
| `definePrompt()` | MCP Prompt with optional arguments | `globalPromptRegistry` |
| `defineApp()` | MCP App (Tool + Resource composition) | `globalToolRegistry` + `globalResourceRegistry` |
| `defineTask()` | Async background task tool (experimental) | the task-tool registry (internal) |

## Response Helpers

| Function | Description |
|----------|-------------|
| `text()` | Text content response |
| `json()` | JSON-serialized response |
| `structured()` | `structuredContent` for a tool with an `output` schema |
| `error()` | Error response with `isError: true` |
| `image()` | Base64-encoded image |
| `audio()` | Base64-encoded audio |
| `multi()` | Multi-content response |
| `resourceLink()` | Content block linking to a resource |

## Transport Modes

| Transport | Protocol | Session Mode | Use Case |
|-----------|----------|--------------|----------|
| **Stdio** | — | Single session | CLI, local development (Claude Desktop, VS Code) |
| **Streamable HTTP** (stateful) | 2025-03-26 | Persistent sessions | Production, Docker, multi-client |
| **Streamable HTTP** (stateless) | 2025-03-26 | Per-request | Serverless, edge, horizontal scaling |
| **SSE** (legacy) | 2024-11-05 | Persistent sessions | Backwards compatibility |

```typescript
import { createServer } from 'mcp-server-framework';

const identity = { name: 'my-server', version: '1.0.0' };

// Stdio (default)
createServer({ ...identity, transport: { mode: 'stdio' } });

// HTTP
createServer({ ...identity, transport: { mode: 'http', port: 8000 } });

// HTTPS (or leave out `tls` and set MCP_TLS_CERT_PATH, MCP_TLS_KEY_PATH)
createServer({
  ...identity,
  transport: { mode: 'https', port: 8443, tls: { certPath: '/certs/cert.pem', keyPath: '/certs/key.pem' } },
});

// Stateless (serverless / edge)
createServer({ ...identity, transport: { mode: 'http', port: 8000, stateless: true } });
```

Legacy SSE needs a session per stream, so it stays off in stateless mode. HTTP binds to `127.0.0.1`
unless told otherwise; on an address others can reach, it needs the `auth` option or a decision to
run open (see [Authentication](#authentication)).

## Configuration

The framework follows the [12-Factor App](https://12factor.net/config) methodology.
Sources are merged in order of precedence:

```
Defaults → .env file → Config file → Environment variables → Programmatic overrides
```

Booleans accept `true/false/1/0/yes/no/on/off`; anything else is a configuration error, and an empty
value counts as unset. Settings with fixed options accept them in any case. Durations read like
`15m` or `1.5h`, byte sizes like `10mb`.

A server's own settings come from the same places when it parses them from `readEnvironment()`, with its
config-file section mapped to variable names as the argument:

```typescript
import { readEnvironment, getAppConfig } from "mcp-server-framework";

const file = getAppConfig<{ timeout?: string }>("myapp");
const env = readEnvironment(file?.timeout ? { MYAPP_TIMEOUT: file.timeout } : {});
const timeout = env["MYAPP_TIMEOUT"] ?? "30s"; // .env < config file < environment
```

At start-up, every `MCP_*` variable the server does not know is reported as a warning, with the closest
name it does know: a mistyped name would otherwise do nothing, unnoticed. Only the name is logged, never the
value. A server whose own settings use the `MCP_` prefix names them with `registerEnvVariables()` before
the config is read.

### Config file

The first of `config.toml`, `config.yaml`, `config.yml`, `config.json` in the working directory is
used, or the file `MCP_CONFIG_FILE_PATH` names. Sections and keys are strict: a typo makes the file
invalid. `MCP_CONFIG_DISCOVERY=false` stops the search in the working directory, for a server that an
agent or a gateway starts in its own directory; `MCP_CONFIG_FILE_PATH` still applies.

```toml
[transport]
mode = "http"
host = "127.0.0.1"
port = 8000

[security]
trust_proxy = "loopback"

[session]
max_sessions = 100

[logging]
level = "info"
format = "json"
```

| File | Missing | Invalid |
|------|---------|---------|
| Named by `MCP_CONFIG_FILE_PATH` | Warning | The start aborts |
| Found in the working directory, with a protective part | — | The start aborts |
| Found in the working directory, otherwise | — | Ignored with an error in the log: it may belong to something else |

Protective parts limit what the server offers, allows or records: `[auth]`, `[security]`, `[logging]` `audit_file` and
`audit_tool_io`, and every section registered with `{ protective: true }`. Ignoring a file that sets one could quietly
lift the limit, so the start aborts instead.

Own sections are added with `registerConfigSection()`. Pass `{ protective: true }` for a section that limits what the
server offers, such as a tool allowlist.

### Settings

| Environment variable | `[transport]` key | Default | Description |
|----------------------|-------------------|---------|-------------|
| `MCP_TRANSPORT` | `mode` | `stdio` | `stdio`, `http` or `https` |
| `MCP_BIND_HOST` | `host` | `127.0.0.1` | Address to bind to |
| `MCP_PORT` | `port` | `8000` | Port to listen on |
| `MCP_BASE_URL` | `base_url` | *(derived)* | Public base URL behind a proxy/domain (OAuth issuer/redirects, RFC 9728 metadata URL, trusted host). A path (`https://mcp.example.com/app/client`) mounts the MCP and OAuth routes below it; health and metrics stay at the root |
| `MCP_STATELESS` | `stateless` | `false` | Stateless mode (no sessions) |
| `MCP_JSON_RESPONSE` | `json_response` | `false` | Prefer JSON over SSE for non-streaming responses; notifications are dropped |
| `MCP_LEGACY_SSE_ENABLED` | `sse_enabled` | `false` | Legacy SSE transport; stays off in stateless mode |
| `MCP_TLS_CERT_PATH` | `tls.cert_path` | — | Certificate (PEM), required for `https` without the `tls` option |
| `MCP_TLS_KEY_PATH` | `tls.key_path` | — | Private key (PEM), required for `https` without the `tls` option |
| `MCP_TLS_CA_PATH` | `tls.ca_path` | — | CA certificate (PEM) |

| Environment variable | `[security]` key | Default | Description |
|----------------------|------------------|---------|-------------|
| `MCP_ALLOWED_HOSTS` | `allowed_hosts` | *(derived)* | Allowed hosts for DNS rebinding protection (comma-separated) |
| `MCP_RATE_LIMIT_MAX` | `rate_limit_max` | `1000` | Requests per window, at least 100 |
| `MCP_RATE_LIMIT_WINDOW_MS` | `rate_limit_window` | `15m` | Rate limit window |
| `MCP_BODY_SIZE_LIMIT` | `body_size_limit` | `1mb` | Max request body size |
| `MCP_TRUST_PROXY` | `trust_proxy` | — | Express trust proxy: hop count, keyword, IP/CIDR or hostname |
| `MCP_CORS_ORIGIN` | `cors_origin` | — | Allowed origins (comma-separated); without it, no CORS |
| `MCP_CORS_CREDENTIALS` | `cors_credentials` | `false` | Allow credentials in CORS requests |
| `MCP_HELMET_HSTS` | `helmet_hsts` | *(on with TLS)* | `Strict-Transport-Security` header |
| `MCP_HELMET_CSP` | `helmet_csp` | *(Helmet default)* | CSP directives, each replacing Helmet's directive of the same name, or `false` to disable |
| `MCP_HELMET_FRAME_OPTIONS` | `helmet_frame_options` | `DENY` | `DENY` or `SAMEORIGIN` |

| Environment variable | `[session]` key | Default | Description |
|----------------------|-----------------|---------|-------------|
| `MCP_MAX_SESSIONS` | `max_sessions` | `200` | Concurrent sessions in total |
| `MCP_MAX_SESSIONS_PER_PRINCIPAL` | `max_sessions_per_principal` | `50` | Concurrent sessions of one authenticated principal; over it, `429` |
| `MCP_MAX_STREAMABLE_HTTP_SESSIONS` | `max_streamable_http_sessions` | *(`MCP_MAX_SESSIONS`)* | Concurrent Streamable HTTP sessions |
| `MCP_MAX_SSE_SESSIONS` | `max_sse_sessions` | `50` | Concurrent legacy SSE sessions, at most `MCP_MAX_SESSIONS` |
| `MCP_SESSION_TIMEOUT` | `session_timeout` | `30m` | Close a session after this long with no request open; at least `1m` |

| Environment variable | `[auth]` key | Default | Description |
|----------------------|--------------|---------|-------------|
| `MCP_AUTH_ENABLED` | `enabled` | *(on)* | Master switch of `resolveAuthConfig()`, see [Authentication](#authentication) |
| `MCP_AUTH_REQUIRED_SCOPES` | `required_scopes` | — | Scopes every request to `/mcp` needs (comma-separated) |
| `MCP_AUTH_ACCESS_TOKEN_TTL` | `access_token_ttl` | `1h` | Lifetime of the access tokens this server issues |
| `MCP_AUTH_REFRESH_TOKEN_TTL` | `refresh_token_ttl` | `30d` | Lifetime of its refresh tokens, rotated on every use |
| `MCP_AUTH_API_KEY_HEADER` | `api_key_header` | `false` | Opt-in for header-based API keys, reported as `apiKeyHeader` |
| `MCP_AUTH_CLIENT_METADATA` | `client_metadata` | `false` | Clients may identify themselves by URL (Client ID Metadata Documents) |
| `MCP_AUTH_CLIENT_METADATA_HOSTS` | `client_metadata_hosts` | — | Hosts such documents are accepted from (`*.example.com` works) |
| `MCP_AUTH_REDIRECT_SCHEMES` | `redirect_schemes` | — | Private-use redirect schemes accepted beyond the reverse-domain ones |
| `MCP_AUTH_DPOP` | `dpop` | `false` | Clients may bind their tokens to a key of theirs (DPoP) |

One machine client and one OIDC provider can be set through the environment; the config file takes
any number as tables:

| Environment variable | `[auth.clients.<id>]` key | Description |
|----------------------|---------------------------|-------------|
| `MCP_AUTH_SERVICE_CLIENT_ID` | *(table name)* | Client id |
| `MCP_AUTH_SERVICE_CLIENT_SECRET` | `secret` | Secret, at least 32 characters |
| `MCP_AUTH_SERVICE_CLIENT_SECRET_FILE` | `secret_file` | File holding the secret |
| `MCP_AUTH_SERVICE_CLIENT_PUBLIC_KEY` | `public_key` | Public key (PEM or JWK), for `private_key_jwt` |
| `MCP_AUTH_SERVICE_CLIENT_PUBLIC_KEY_FILE` | `public_key_file` | File holding the public key |
| `MCP_AUTH_SERVICE_CLIENT_SCOPES` | `scopes` | Upper bound for its scopes |
| — | `description`, `enabled` | Label, and a switch for this client |

| Environment variable | `[auth.providers.<name>]` key | Description |
|----------------------|-------------------------------|-------------|
| `MCP_AUTH_OIDC_ISSUER` | `issuer` | OIDC issuer URL; setting it adds the provider |
| `MCP_AUTH_OIDC_REDIRECT_HOST` | `redirect_host` | Where browsers reach the provider, when it differs from the issuer |
| `MCP_AUTH_OIDC_CLIENT_ID` | `client_id`, `id` | Client id at the provider |
| `MCP_AUTH_OIDC_CLIENT_SECRET` | `client_secret`, `secret` | Client secret at the provider |
| `MCP_AUTH_OIDC_CLIENT_SECRET_FILE` | `secret_file` | File holding the client secret |
| `MCP_AUTH_OIDC_NAME` | `display_name` | Label on the login page |
| `MCP_AUTH_OIDC_SCOPES` | `scopes` | Scopes requested from the provider, by default `openid,email,profile` |
| — | `type`, `enabled`, `granted_scopes` | Provider kind (`google`, `github`, `oidc`), a switch for it, and the scopes signing in grants |

| Environment variable | `[logging]` key | Default | Description |
|----------------------|-----------------|---------|-------------|
| `LOG_LEVEL` | `level` | `info` | `trace`, `debug`, `info`, `warn` or `error` |
| `LOG_FORMAT` | `format` | `text` | `text` or `json` |
| `LOG_TIMESTAMP` | `timestamp` | `false` | Timestamps in text output |
| `LOG_COMPONENT` | `component` | `false` | Component names in text output |
| `LOG_DIR` | `log_dir` | — | Directory for log files; without it, no files |
| `LOG_AUDIT_FILE` | `audit_file` | — | Audit log (JSON Lines): one file the framework never rotates or deletes |
| `LOG_AUDIT_TOOL_IO` | `audit_tool_io` | `summary` | Audit depth per tool call (scrubbed): `off`, `summary` or `full` |
| `LOG_MAX_FILE_SIZE` | `max_file_size` | `10mb` | Size before a log file rotates (not the audit log) |
| `LOG_MAX_FILES` | `max_files` | `3` | Rotated log files to keep (not the audit log) |
| `LOG_RETENTION_DAYS` | `retention_days` | `0` | Delete log files older than this; `0` keeps them |

| Environment variable | `[telemetry]` key | Default | Description |
|----------------------|-------------------|---------|-------------|
| `OTEL_ENABLED` | `enabled` | `false` | Master switch for tracing & metrics |
| `OTEL_SERVICE_NAME` | `service_name` | *(server name)* | Service name |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `exporter_endpoint` | — | OTLP endpoint |
| `OTEL_TRACES_EXPORTER` | `traces_exporter` | `otlp` | `otlp`, `console` or `none` |
| `OTEL_METRICS_EXPORTER` | `metrics_exporter` | `prometheus` | `otlp`, `prometheus` (`/metrics`), `console` or `none`, comma-separated |
| `OTEL_METRIC_EXPORT_INTERVAL` | `metric_export_interval` | `60s` *(SDK default)* | Push interval of the `otlp` and `console` metric exporters (duration or ms) |
| `OTEL_LOGS_EXPORTER` | `logs_exporter` | `none` | Log exporter |
| `OTEL_LOG_LEVEL` | `log_level` | `warn` | SDK diagnostic log level |

Environment only: `NODE_ENV` (`development`, `production`, `test`), and `MCP_SCRUB_ENABLED`,
`MCP_SCRUB_ADDITIONAL_KEYS`, `MCP_SCRUB_ALLOW_KEYS`, which take effect through `resolveScrubConfig()`
(see [Tool-Result Redaction](#tool-result-redaction)).

## Subpath Exports

For advanced use cases, internal modules are available via subpath imports:

| Import Path | Purpose |
|-------------|---------|
| `mcp-server-framework` | Main API: `createServer`, `defineTool`, auth providers, guards, helpers |
| `mcp-server-framework/logger` | Logger configuration, child loggers, `SecretScrubber` |
| `mcp-server-framework/session` | Session internals, `SessionStore` interface |
| `mcp-server-framework/telemetry` | OpenTelemetry tracing & metrics |
| `mcp-server-framework/errors` | Error classes |
| `mcp-server-framework/http` | Express app and HTTP transport, for embedding (lazy-loaded) |
| `mcp-server-framework/config` | Resolved config, own config sections |

```typescript
import { ValidationError } from 'mcp-server-framework/errors';
import { withSpan } from 'mcp-server-framework/telemetry';
import { SecretScrubber } from 'mcp-server-framework/logger';
import type { SessionStore } from 'mcp-server-framework/session';
```

## Architecture

```
src/
├── mcp/           # MCP Protocol Layer
│   ├── capabilities/  # Registries, define*() factories, apps, tasks
│   ├── handlers/      # Ping, progress
│   ├── responses/     # text(), json(), error(), image(), audio(), multi()
│   └── types/         # ToolDefinition, ResourceDefinition, ToolContext
├── server/        # Server Infrastructure
│   ├── auth/          # OAuth 2.1, OIDC auto-discovery, guards
│   ├── builder/       # McpServerBuilder (fluent API)
│   ├── http/          # Express app factory, HTTP/HTTPS server (lazy-loaded)
│   ├── middleware/     # Helmet, DNS rebinding, rate limiting, auth
│   ├── routes/        # Health, readiness, metrics, streamable HTTP, SSE
│   ├── session/       # SessionManager, SessionStore, Housekeeper, McpSession
│   └── transport/     # Stdio, Streamable HTTP, SSE transports
├── telemetry/     # OpenTelemetry traces, metrics, SDK init (lazy-loaded)
├── logger/        # Structured Logging
│   ├── audit/         # Parallel JSON-Lines security/activity audit trail
│   ├── core/          # Log context, trace context, types
│   ├── formatters/    # JSON (ECS), text
│   └── writers/       # Console, file
├── errors/        # Error System
│   ├── core/          # AppError, ErrorCodes, HTTP/JSON-RPC mappings
│   └── categories/    # Validation, Protocol, Session, Transport, Auth, Operation, System
├── config/        # Configuration
│   └──                # Env schema (Zod), config cache, file parser
└── utils/         # Helpers — SecretScrubber engine, string/env/interpolation helpers
```

## Security

The HTTP middleware stack runs before the MCP SDK processes any request:

```
Request → Trust Proxy → Access Log → Helmet → CORS → Content-Encoding → Body Parser
        → DNS Rebinding → Rate Limiter → Auth → Protocol Version → SDK
```

- **Helmet**: Security headers (CSP, X-Frame-Options, HSTS, Referrer-Policy, etc.)
- **DNS Rebinding Protection**: Host header validation against allowed hosts
- **Rate Limiting**: Configurable window and max requests, with a stricter fixed limit on the OAuth endpoints
- **Content-Encoding**: Compressed request bodies are refused with `415`, before any parser runs
- **Trust Proxy**: Native Express trust-proxy support for reverse proxies (nginx, Traefik, Cloud LBs)
- **Secret Scrubbing**: values of sensitive keys, JWTs, Bearer/Basic credentials, AWS keys, URL credentials and private keys redacted from all log output
- **Log Injection Guard**: CWE-117 protection — ANSI escapes stripped, injection attempts neutralized

### Tool-Result Redaction

Every tool (and task-tool) result passes a single secret-redaction boundary between the handler
and the SDK — before it reaches the client transcript and the model provider. Default **ON**.

```typescript
import { createServer } from 'mcp-server-framework';

createServer({
  name: 'my-server',
  version: '1.0.0',
  // true (default) | false | { additionalKeys, allowKeys }
  scrubToolResults: {
    additionalKeys: ["fernet"], // extra key-name fragments to redact
    allowKeys: ["public_key"], // exact key names never redacted by key-matching
  },
});
```

- `structuredContent` is scrubbed recursively; text content, embedded-resource text, and
  `resource_link` fields are scrubbed as text. Binary payloads (`image`/`audio` data, resource
  `blob`) pass through verbatim.
- Text is read the way its formats are written: quoted and escaped values, triple quotes,
  multi-line dotenv values, YAML blocks and Markdown fences. Every string literal is decoded and
  scrubbed as a text of its own, so a secret is found however often it was escaped — inside a JSON
  string inside a log line, for example. Keys are judged exactly like object keys (`allowKeys` and
  `additionalKeys` included, also for URL query parameters). Masks keep documents valid: after `:`
  the mask is quoted (`"**********"`), numbers become a quoted mask, booleans and null stay.
- Domain rules are declared, not coded: `dropKeys` (remove a field entirely), `sensitivePaths`
  (mask innocuously-named keys in a secret context, e.g. `endpoint.params.url`), and
  `maskWhenSibling` (flag-driven masking, e.g. `is_secret` → `value`).
- **One result, one set of masks.** Whatever any part of a result masks — `structuredContent`, a
  text block, an embedded resource, a link — is removed from every other part too, raw and
  JSON-escaped up to three levels. A number goes only where it stands alone in rendered text or
  matches a whole value in `structuredContent`, a date never: an equal one elsewhere is usually a
  coincidence, and a mask in its place would break a document. Every scrub call is consistent
  within itself the same way (`password=S … connected with S` masks both).
- **Fail-closed**: if scrubbing itself fails, the result is withheld and replaced by a generic
  error — an unscrubbed result never leaves the server.
- Tools whose purpose is returning a secret opt out via `defineTool({ scrubResult: false })`.
- Prompt messages, completion values and resource template listings pass the same scrubber, each
  as one unit. `_meta` and annotations are protocol metadata and stay as written — keep secrets
  out of them.
- `resources/read` bypasses this boundary entirely, so resources are scrubbed at two sibling
  stages instead: ephemeral resources are scrubbed on register in the `DynamicResourceRegistry`
  (same `scrub` option shape on `configureDynamicResourceRegistry`); static resources/templates
  are scrubbed on read (same scrubber as `scrubToolResults`, wired automatically). `register()`
  returns the `size` of what it stored, after scrubbing: put it on the link
  (`ResourceLinkSpec.size`, MCP's `size`) to tell the client what it will receive.
- **Documents are scrubbed as documents, wherever they sit.** A JSON or TOML document inside a
  string — a resource body, a config file kept in a field, a fenced block, a JSON string inside
  another — is recognised by its content (`{…}`/`[…]`, TOML table lines), scrubbed as an object so
  the declarative rules above apply inside it, and written back only when something changed (JSON
  keeps its indentation, TOML is normalized). Declaring the mimeType (`json`, `toml`) still matters
  for a document without these signs, such as a TOML file without tables. A document that does not
  parse is scrubbed as text, without those rules; `isStructuredDocument(text, mimeType)` (from
  `/logger`) tells in advance, for a consumer that would rather withhold such a text.
- `resolveScrubConfig(base?)` layers the `MCP_SCRUB_ENABLED` / `MCP_SCRUB_ADDITIONAL_KEYS` /
  `MCP_SCRUB_ALLOW_KEYS` env vars onto a programmatic `base` (env wins on the master switch;
  key lists are unioned) — pass its result to both `scrubToolResults` and
  `configureDynamicResourceRegistry`'s `scrub` option so the two stay in sync:
  ```typescript
  import { configureDynamicResourceRegistry, createServer, resolveScrubConfig } from 'mcp-server-framework';

  const scrub = resolveScrubConfig({ dropKeys: ["deployed_config"] });
  createServer({ name: 'my-server', version: '1.0.0', scrubToolResults: scrub });
  configureDynamicResourceRegistry({ scrub });
  ```
  It is **opt-in**: a consumer that passes its own config straight to `createServer()` never sees
  `MCP_SCRUB_*` take effect. Note also that `base: false` carries no rules, so re-enabling via
  `MCP_SCRUB_ENABLED=true` yields the generic heuristics without your domain rules — compose
  explicitly if yours must survive every switch combination.

## Authentication

Authentication is **on by default on HTTP**, and a server does not end up open by accident:

| Situation | Result |
|-----------|--------|
| `auth` option set | Enforced on `/mcp` |
| `MCP_AUTH_ENABLED=true` or `[auth].enabled = true`, no `auth` option | Startup error |
| No `auth` option, on an address others can reach (such as `0.0.0.0`) | Startup error, unless `MCP_AUTH_ENABLED=false`, `[auth].enabled = false` or `auth: { enabled: false }` decides otherwise |
| No `auth` option, on loopback | Runs, with a warning |
| stdio | Auth does not apply |

`createOAuthProvider(config | config[], options)` builds the authorization server from a config
discriminated on `type`: `'github' | 'google' | 'oidc' | 'oauth2'`.

```typescript
import { createServer, createOAuthProvider } from 'mcp-server-framework';

const serverUrl = 'http://localhost:8000';

// OIDC auto-discovery (Keycloak, Auth0, Okta, Entra ID, ...)
const oauth = await createOAuthProvider(
  {
    type: 'oidc',
    issuer: 'https://auth.example.com',
    clientId: process.env.OIDC_CLIENT_ID!,
    clientSecret: process.env.OIDC_CLIENT_SECRET!,
  },
  { serverUrl },
);

const { start } = createServer({
  name: 'secure-server',
  version: '1.0.0',
  transport: { mode: 'http' },
  auth: { ...oauth.authOptions, issuerUrl: new URL(serverUrl) },
});
await start();
```

Pass an **array** of configs to enable multi-provider mode — people pick one on the login page.
`resolveAuthConfig()` reads providers, clients and token lifetimes from `[auth]` and the environment
instead of code. It throws when auth is on and nobody could sign in; a server with a login of its own
passes `{ ownLogin: true }`, and `{ defaultEnabled: false }` keeps auth opt-in.

**Ways to sign in**, which can be combined:
- **OIDC Auto-Discovery** (`type: 'oidc'`) — fetches `.well-known/openid-configuration` from the issuer when a sign-in first needs it
- **GitHub, Google** (`type: 'github'` / `'google'`) — built-in presets; only `clientId`/`clientSecret` needed
- **Custom OAuth2** (`type: 'oauth2'`) — the explicit-endpoints escape hatch for any other provider; needs `upstreamLogin`
- **Your own login** (`localLogin`) — a form on the same login page, checked by your `verify` function
- **Machine clients** (`clientCredentials`) — the `client_credentials` grant, with a secret or a signed assertion (`private_key_jwt`)
- **Custom Token Verifier** — `auth: { provider: { verifyAccessToken } }` for API keys, custom JWTs, or any auth scheme

A sign-in through a provider ends in a token of this server, and provider tokens are neither accepted
nor passed on. By default the provider's subject is the principal and `grantedScopes` its scopes;
`upstreamLogin.resolve` decides differently.
Clients can identify themselves by URL (Client ID Metadata Documents) and bind tokens to a key (DPoP),
once the server switches these on (`clientMetadata`, `dpop`).

**Who is asking.** Every hook that checks a credential — `localLogin.verify`, `clientCredentials.authenticate`,
a request authenticator's `authenticate`, `upstreamLogin.resolve` and `revalidate` — is told the caller
(`CallerInfo.remoteAddress`): the connection's peer, or with `MCP_TRUST_PROXY` the client a trusted proxy
names. When the hook checks the credential at another service, pass it on as a proxy would
(`Forwarded: for=…`, RFC 7239, or `X-Forwarded-For`), so that service limits each caller and not this
server. When that service refuses further attempts for now, throw `TooManyAttemptsError(retryAfterSeconds)`:
the client gets `429` with `Retry-After` instead of a server error. A tool learns its caller the same way
(`context.caller`), for every request it makes to another service on the caller's behalf; code without a
context at hand (a resource handler, a shared client) reads `currentCaller()`.

Redirect URIs are limited to `https`, loopback `http`, and private-use schemes with a dot (RFC 8252);
`MCP_AUTH_REDIRECT_SCHEMES` allows others, such as `claude`.

**Permission Guards** — `requireAuth()`, `requireScope()`, `hasScope()` for tool-level access control.
`requiredScopes` on a definition does the same declaratively. A list only shows what a call would
allow when `auth.scopeFilterCapabilities` is set.

Health (`/health`, `/ready`) and metrics (`/metrics`) endpoints remain unauthenticated for probes.

## Error Handling

All framework errors extend `AppError` with structured metadata:

```typescript
import { McpProtocolError, SessionError, ValidationError } from 'mcp-server-framework/errors';

throw McpProtocolError.invalidRequest('Missing required parameter');
throw SessionError.sessionExpired('sess-abc123');
throw ValidationError.fieldRequired('name');
```

Each error includes: unique `errorId` (UUID), `code`, `statusCode` (HTTP), `mcpCode` (JSON-RPC),
`recoveryHint`, `cause` chain, and `timestamp`.

## Process Error Handling

The framework handles SIGINT and SIGTERM with a graceful shutdown. After an unhandled rejection or an
uncaught exception, it logs the error, shuts down gracefully and exits with code 1. The `shutdown`
option sets the signals, the timeout, and whether a shutdown that takes too long forces the exit.

## Tech Stack

### Core

| Technology | Version | Purpose |
|------------|---------|---------|
| TypeScript | ^5.0 | Strict mode, ES2022 target, `exactOptionalPropertyTypes`, `verbatimModuleSyntax` |
| Node.js | `^22.23.4`, `^24.22.1`, `>=26.12.1` | Runtime (ESM, `node:` built-ins) |
| `@modelcontextprotocol/sdk` | ^1.32.2 | MCP Protocol SDK — tools, resources, prompts, transports |
| Express | ^5.2.1 | HTTP/HTTPS transport (lazy-loaded) |
| Zod | ^4.6.7 | Runtime schema validation for tool inputs and config |
| `jose` | ^6.2.3 | JWT verification and client assertions |

### Security & Middleware

| Technology | Version | Purpose |
|------------|---------|---------|
| Helmet | ^8.1.0 | Security headers (CSP, X-Frame-Options, HSTS, etc.) |
| `express-rate-limit` | ^8.2.1 | Configurable request rate limiting |
| CORS | ^2.8.5 | Cross-origin resource sharing |

### Observability (opt-in, lazy-loaded)

| Technology | Version | Purpose |
|------------|---------|---------|
| `@opentelemetry/sdk-node` | 0.222.0 | OTEL SDK orchestration |
| `@opentelemetry/api` | ^1.9.0 | Tracing API, span context |
| `@opentelemetry/sdk-metrics` | 2.11.0 | Metrics collection & export |
| `@opentelemetry/instrumentation-http` | 0.222.0 | Automatic HTTP span instrumentation |
| `@opentelemetry/instrumentation-express` | 0.70.0 | Automatic Express route instrumentation |
| `@opentelemetry/exporter-prometheus` | 0.222.0 | Prometheus `/metrics` endpoint |
| `@opentelemetry/exporter-trace-otlp-http` | 0.222.0 | OTLP trace export (Jaeger, Grafana, etc.) |
| `@opentelemetry/exporter-metrics-otlp-http` | 0.222.0 | OTLP metric export |

### Configuration & Utilities

| Technology | Version | Purpose |
|------------|---------|---------|
| dotenv | ^17.3.1 | `.env` file loading |
| smol-toml | ^1.9.1 | TOML config file parsing |
| yaml | ^2.7.1 | YAML config file parsing |

> **Note**: Express, Zod, and the MCP SDK are regular **dependencies**, installed automatically.
> The heavy OpenTelemetry packages (SDK, exporters, instrumentation) are **optional
> dependencies** — installed by default but safe to omit (`npm install --omit=optional`) for
> stdio-only deployments; telemetry degrades gracefully when absent. `@opentelemetry/api` (the
> lightweight tracing API re-exported from this package's public types) stays a regular
> dependency so type resolution never breaks.
