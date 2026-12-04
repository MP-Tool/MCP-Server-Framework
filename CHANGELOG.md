# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.3.0] - feat: Node2Shell hardening, security fixes, cleaner structure

### Breaking

This release breaks the public API on purpose, without deprecations, to reach a clean structure. Check every entry
here when you upgrade from 1.2.

- **Patched Node.js required** (Node2Shell, CVE-2026-111497): `engines.node` is `^22.23.4 || ^24.22.1 || >=26.12.1`, was
  `>=20.0.0`. Node.js 20, 23 and 25 are dropped. With `engine-strict`, `npm install` fails on anything older.
- **Zod 4** replaces Zod 3, which closes the `zod` < 4.6.6 audit finding. Consumer schemas passed to `defineTool` and the
  like must be Zod 4: use the framework's `z` export, and see the [Zod 4 migration guide](https://zod.dev/v4/changelog).
  `z.ZodTypeAny` becomes `z.ZodType`, `z.AnyZodObject` becomes `z.ZodObject`, and validation messages read differently.
  Tool input schemas no longer say `additionalProperties: false`; extra arguments are still dropped. Use
  `z.strictObject()` to announce that.
- **A tool with an `output` schema must return `structuredContent`, now also at compile time**
  (MP-Tool/komodo-mcp-server#192): the handler type allowed `text()`, which then failed every call with
  `Output validation error`. Such a handler now returns `structured()` or `error()`, in the schema's shape. Consumers
  with a text-only branch no longer compile: that branch never worked. New types: `StructuredToolResult`,
  `ToolErrorResult`, `ToolResultFor`.
- **Signing in through a provider issues this server's own tokens**: clients used to receive the provider's tokens, and
  the server accepted anything its UserInfo endpoint honoured, which the MCP authorization specification forbids.
  - `mapUserInfo`, `onTokenExchanged`, `authInfoExpiry`, `tokenTtlMs`, `refreshTokenSupport` and
    `UpstreamEndpoints.revocationUrl` are gone. Use `upstreamLogin: { resolve, revalidate }`;
    `resolve({ provider, claims, idToken })` returns the principal. Without it the principal is `<provider>:<subject>`.
    Lifetimes: `accessTokenTtlMs`.
  - An `oauth2` provider needs `upstreamLogin` and a `userinfoUrl`.
  - `resolveOidcEndpoints` is now `resolveOidcProvider`; a discovery document needs `issuer` and `jwks_uri`.
  - Spread `authOptions` from `createOAuthProvider()` into `auth`, as it also carries what has no handler of its own.
- **The login page is always shown**, also for one provider: it names the client, and continuing is the person's consent.
  A custom `LoginPageRenderer` must render provider buttons as forms posting to `/authorize/upstream`; `?provider=` links
  are gone because they skipped the page. `localForm` is now always passed, with empty `methods` when only providers exist.
- **Authentication is on unless you say otherwise, and a server no longer ends up open by accident:**
  - `resolveAuthConfig()` defaults to on. With no provider and no client it throws at startup. A server with a login of
    its own passes `{ ownLogin: true }`, which replaces `{ defaultEnabled: true }`; `{ defaultEnabled: false }` keeps auth
    opt-in. On stdio, where auth does not apply, it reports off.
  - `MCP_AUTH_ENABLED=true` or `[auth].enabled = true` on HTTP without the `auth` option is a startup error. It used to
    run without any authentication while the setting said otherwise.
  - HTTP without the `auth` option on an address others can reach (such as `0.0.0.0`, also behind an auth proxy) is a
    startup error unless `MCP_AUTH_ENABLED=false`, `[auth].enabled = false` or `auth: { enabled: false }` says so. On
    loopback it runs with a warning.
- **`FrameworkErrorFactory` is gone**: every entry forwarded 1:1 to a static on an error class, so there were two ways to
  do everything. Call the class directly: `FrameworkErrorFactory.validation.fieldRequired("x")` becomes
  `ValidationError.fieldRequired("x")`, likewise `.mcp` → `McpProtocolError`, `.session` → `SessionError`, `.transport` →
  `TransportError`, `.configuration` → `ConfigurationError`, `.operation` → `OperationError`, `.cancellation` →
  `OperationCancelledError`, `.internal` → `InternalError`, `.registry` → `RegistryError`, `.auth` →
  `AuthenticationError` / `AuthorizationError`. The `.custom` entries become `new <Class>(message, options)`.
  `FrameworkErrorFactory.isAppError` is `AppError.isAppError`; `FrameworkErrorFactory.normalize` and `InternalError.wrap`
  are `AppError.wrap`, which keeps an existing `AppError` and wraps anything else. The type `FrameworkErrorFactoryType` is
  gone with it.
- **The heartbeat options are gone**: `session.keepAliveIntervalMs` and `session.maxMissedHeartbeats` did nothing, because
  no SDK transport has `sendHeartbeat`. Remove them from your options. Also gone: `HeartbeatCapableTransport`,
  `HeartbeatState`, `isHeartbeatCapable`, `TransportContext.heartbeat`, `SESSION_CLOSE_REASONS.HEARTBEAT_FAILURE` and
  `SessionStats.heartbeatFailureCount`.
- **The public API is smaller**: names only the framework itself needs are gone.
  - From the root, now only on their subpath: telemetry (`withSpan`, `withSpanSync`, `getTracer`, `MCP_ATTRIBUTES`,
    `initializeTelemetry`, `shutdownTelemetry`, `isTelemetryEnabled`, and the types `TelemetryConfig`, `SpanOptions`,
    `ServerMetrics`, `ServerStats`) from `/telemetry`; `Logger` and `getLoggerConfig` from `/logger`; `createAuthContext`
    and `ANONYMOUS_AUTH` from `/session`.
  - Gone from the root: `toOAuthProviderConfigs`, `toRegisteredClients`, `AuthProviderInput`, `AuthClientInput` (use
    `resolveAuthConfig`, or build `OAuthProviderConfig` yourself); `fetchOidcDiscovery`, `getOidcDiscovery`,
    `clearOidcDiscoveryCache`, `OidcDiscoveryDocument`, `OidcDiscoveryOptions`; `extractBearerToken`; `parseEnvBoolean`,
    `getEnvString`, `getEnvOptional`; `ConfigConstraintViolation`; `ProxyOAuthServerProvider`, `ProxyOptions`,
    `ProxyEndpoints` (import them from `@modelcontextprotocol/sdk`).
  - Gone from subpaths: `/errors` `TransportErrorMessage`, `TransportErrorMessageKey`, `REDACTED_PLACEHOLDER`,
    `VALIDATION_LIMITS`, `ErrorCodeToHttpStatus`; `/logger` `mcpLogger`, `initializeAuditLog`, `resolveAuditFilePath`,
    `AuditLogOptions`; `/session` `SessionHousekeeper`, `HousekeeperConfig`, `createSession`, `createTransportContext`,
    `McpSessionOptions`, `CloseCallback`, `ErrorCallback`, `CloseSessionCallback`; `/http` `startHttpServer`,
    `startHttpsServer`, `readTlsCredentials`, `HttpServerOptions`, `HttpsServerOptions`; `/config`
    `ConfigConstraintViolation`.
- **Interfaces you may implement grew**: `SessionManager` has `isClosing`, `stopAccepting()` and
  `hasCapacityForPrincipal()`, `TransportHandle` has `drain()`.

### Behavior changes

Nothing to change in your code, but you may notice these. The details are in the sections below.

- **Booleans are strict**: anything but `true/false/1/0/yes/no/on/off` in the environment is a startup error, and an empty
  value means unset.
- **Unknown `MCP_*` variables are named at start-up**, from the environment and from `.env`, as a warning with the
  closest known name (`MCP_PROT` → `MCP_PORT`): a mistyped name did nothing, and nobody noticed. Only the name is logged,
  never the value; the start goes on.
- **Config files are strict**: an unknown section or key at any depth makes a file invalid. An invalid file set via
  `MCP_CONFIG_FILE_PATH`, or a discovered one with a protective part (`[auth]`, `[security]`, the audit trail, or a
  consumer section registered as protective), stops the start; other discovered ones are ignored with a logged error. This catches a copy of the old README example, whose `[session] timeout_ms` never existed,
  and a foreign file with a `[security]` section, such as Hugo's `config.toml` in the working directory. Move such a file,
  or point `MCP_CONFIG_FILE_PATH` at the right one.
- **The audit log stays in one file**: the framework no longer rotates or deletes it, so `LOG_MAX_FILE_SIZE` and
  `LOG_MAX_FILES` apply to the application logs only. It grows until you rotate it yourself, for example with
  logrotate: a file moved aside or deleted is recreated with the next record.
- **`/ready` no longer reports session counts**; the status code and `status` text are unchanged.
- **Masked numbers in `structuredContent` become `0`**, instead of breaking the output schema with a string.
- **Duplicate primitives stop the build**: `build()` throws and names them. It used to warn, and every `initialize`
  failed.
- **`MCP_STATELESS` and `[transport].stateless` take effect** for the sessions too.
- **`anonymousScopes` and `requiredScopes` are enforced everywhere**: on resources, prompts and task tools as well.
- **Sessions per principal are limited to 50** by default (`MCP_MAX_SESSIONS_PER_PRINCIPAL`); a gateway sharing one client
  id can reach this and gets `429`.
- **`MCP_MAX_SESSIONS` above 200 now applies to streamable HTTP as well**; set `MCP_MAX_STREAMABLE_HTTP_SESSIONS` to
  keep a
  lower cap. In `FrameworkEnvConfig` that variable and `MCP_MAX_SSE_SESSIONS` are `undefined` when unset.
- **Legacy SSE stays off in stateless mode**: `/sse` answers `501`.
- **Refusals of the HTTP layer are JSON-RPC errors with `id: null`**, on every route, including the plain-text `404` of an
  unknown session and the `{ error }` bodies of legacy SSE. The global handler says "An internal error occurred".
- **Compressed request bodies get `415`.**
- **Shutdown can take up to about 6 seconds longer**, as calls in flight may finish.
- **Prompts and resource reads appear in the request metrics** as `prompt:<name>` and `resource:<uri or template>`, and
  every capability's span carries the request and session id. A failed operation logs a caller's mistake as a warning and
  everything else as an error.
- **Scrubbed text reads differently** (logs, tool-result text, text resources):
  - an unquoted value runs to the end of the line, but stops before a following `key=` or `key: ` pair, so
    `token=abc user=bob` keeps `user=bob`;
  - after `:` the mask is quoted (`password: "**********"`), because YAML reads a bare `**********` as an alias; after
    `=` it stays bare;
  - a number under a sensitive key becomes `"**********"`, a container (`[…]`, `{…}`) one `"**********"`; `true`,
    `false` and `null` stay, as they do in objects;
  - `allowKeys` and `additionalKeys` apply to URL query parameters like everywhere else, and the value of a `dropKeys`
    key is masked in text, where the field cannot be removed;
  - `Bearer` and `Basic` credentials are recognised on one line only, and a token never starts with `=`, so a key named
    `bearer` (`bearer = "…"` in TOML) is no longer mangled into an invalid document.
- **A scrubbed document is written back only when scrubbing changed it**: a JSON or TOML document without secrets keeps
  its formatting and comments, also when declared as `application/json` or `application/toml`, which used to be
  re-serialized every time. A changed JSON document keeps its indentation; a changed TOML document comes back in
  smol-toml's normal form, without comments. A document is recognised whatever type is declared.
- **Purging leaves scalars alone where an equal one is likely a coincidence**: a masked number leaves rendered text only
  where it stands alone (not inside `12345` or `v1.1234`) and `structuredContent` only on an exact match; numbers in
  embedded resources and documents, and dates anywhere, stay, so a mask cannot break JSON or TOML. The content of a
  dropped field leaves rendered text only, a `resource_link` uri is never purged, and a masked span longer than 4096
  characters (context masked to the end of a line or block) is purged by its lines only.
- **An unquoted value is also purged elsewhere by its first word**: where it ends is a guess, so `token=abc please`
  removes both `abc please` and `abc` from the rest of the output.

### Added

- **`MCP_MAX_SESSIONS_PER_PRINCIPAL`** (`[session] max_sessions_per_principal`, `session.maxSessionsPerPrincipal`): at
  most
  this many concurrent sessions per authenticated principal, so no single caller can use up the global limit. Anonymous
  sessions are not counted.
- **`MCP_SESSION_TIMEOUT`** (`[session] session_timeout`, `session.timeoutMs`): how long a session with no request open
  stays before it is closed, as a duration such as `30m` or `24h`. Default `30m`, at least one minute.
- **A path in `MCP_BASE_URL`** (`https://mcp.example.com/app/client`) serves the server below that path, for a reverse
  proxy that shares one host between several apps and passes the path on unchanged. The MCP, SSE and OAuth routes, the
  login page's forms and the browser login's `/auth/<provider>/callback` move below it, and the metadata announces them
  there. Health and metrics stay at the root.
  - The discovery documents are at their RFC 8414 and RFC 9728 locations
    (`/.well-known/oauth-authorization-server/app/client`, `/.well-known/oauth-protected-resource/app/client/mcp`), so the
    proxy passes those on too. There is no `/app/client/.well-known/oauth-authorization-server` and no
    `openid-configuration` document: clients find the server through the protected resource metadata a 401 names.
  - A deployment that already had a path in `MCP_BASE_URL` changed only the issuer until now. Its authorization server
    metadata moves from `/.well-known/oauth-authorization-server` to the location with the path, and its endpoints move
    below the path.
- **Token store**: server-issued opaque tokens, stored only as SHA-256 digests, bound to client and resource. Refresh
  tokens rotate on every use, and replaying a rotated one revokes the whole grant.
- **DPoP** (RFC 9449): tokens bound to a key of the client, with single-use proofs and server nonces, verified by the auth
  middleware. Off by default; `MCP_AUTH_DPOP=true` (or `dpop: true`) switches it on.
- **`private_key_jwt`** (RFC 7523): clients authenticate with a signed assertion instead of a shared secret.
- **`client_credentials`** (OAuth 2.1): non-interactive tokens for pre-registered machine clients, including revocation.
- **Client ID Metadata Documents**: a client can identify itself by an HTTPS URL, as MCP specifies. The document is
  fetched
  through the SSRF-safe path. Off by default, because it needs outbound HTTPS; `MCP_AUTH_CLIENT_METADATA=true` (or
  `clientMetadata`) switches it on.
- **Private-use redirect schemes** (#12, thanks to DUC750): reverse-domain schemes like `com.example.app:` work out of the
  box. Short ones like `claude:` go against RFC 8252 and the MCP specification, so the operator lists them in
  `MCP_AUTH_REDIRECT_SCHEMES` or `[auth].redirect_schemes`. Script and local-file schemes are always refused. The login
  page names such a redirect by its scheme and warns about it like a loopback address: any local app can claim one.
- **Header credentials**: `AuthOptions.requestAuthenticators` lets a server accept credentials such as an API key in a
  header of its own. An authenticator names the request's credential (`credential()`) and verifies it (`authenticate()`).
  Guessing is locked out per address: 20 different wrong credentials in 15 minutes get `429` until the window ends. A
  client retrying one stale credential locks nobody out and is answered from memory for a minute instead of being relayed
  to the verifying service, and a credential accepted within the last day passes a lock.
- **Local logins**: several methods on one page, rotating refresh tokens, and requested scopes and resource indicators are
  honoured. Providers are contacted on demand, so a provider that is down neither delays nor breaks the start.
- `resolveAuthConfig` reads pre-registered clients, token lifetimes, client metadata and DPoP switches and one OIDC
  provider
  from the environment (`MCP_AUTH_OIDC_*`, `MCP_AUTH_SERVICE_CLIENT_*`) or `[auth]`.
- `caseInsensitiveEnum` for a consumer's own settings with fixed options.
- **`registerEnvVariables(names)`**: a consumer names its own `MCP_*` variables, so the start-up check knows them.
- **`readEnvironment(fileValues?)`**: the variables the framework reads its settings from, merged in its order — `.env`,
  then the given config-file values, then the environment — with empty values unset. A consumer parses its own settings
  from it, so they work from `.env` like the framework's: one that read only `process.env` ignored them there without a
  word.
- **Protective consumer sections**: `registerConfigSection(name, schema, { protective: true })` marks a section that
  limits what the server offers, allows or reveals, such as a tool allowlist. A discovered config file that sets it and is
  invalid stops the start, like one with `[auth]`, instead of being ignored.
- **`MCP_CONFIG_DISCOVERY=false`** stops the search for a config file in the working directory, for a server that an
  agent or a gateway starts in its own directory, where its own `config.yaml` lies (MP-Tool/komodo-mcp-server#191).
  `MCP_CONFIG_FILE_PATH` still applies. Read strictly like every switch; unset or empty means on.
- **`FRAMEWORK_VERSION`**: the framework's own version, for a server that reports what it runs on (a health check, diagnostics).
- **Sign-in hooks learn who is asking**: `localLogin.verify`, `clientCredentials.authenticate` (`request.caller`), a
  request authenticator's `authenticate`, `upstreamLogin.resolve` and `RevalidatePrincipal` receive a `CallerInfo` with
  the client's address — the connection's peer, or with `MCP_TRUST_PROXY` the client a trusted proxy names. A hook that
  checks credentials at another service passes it on (`Forwarded`/`X-Forwarded-For`), so that service's limits apply to
  each caller instead of to this server, which would otherwise let a few wrong guesses from anyone lock out everyone.
  Hooks that ignore the argument keep working.
- **Tools learn who called them**: `ToolContext.caller` (`CallerInfo`), for every request a tool makes to another service
  on the caller's behalf — the same address, determined the same way. Over stdio it has no address. `currentCaller()`
  returns it from anywhere in the handling of a request, for code that is not handed a context.
- **`TooManyAttemptsError`**: a hook throws it when the service that checks credentials refuses further attempts for
  now. The client gets `429` with `Retry-After` (`too_many_requests` at the token endpoint, also on refresh, where the
  refresh token stays usable; a message on the login page) instead of a server error.
- **`SecretScrubber.scrub(text, collector?)`** reports what it masked, like `scrubObject` does; the `LiteralCollector`
  type is exported from `/logger`, and a `Set<string>` still fits it.
- **A registered resource reports its size**: `DynamicResourceRegistry.register()` returns `size`, the bytes of the
  stored content after scrubbing — what `resources/read` returns — and `ResourceLinkSpec.size` puts it on the
  `resource_link` as MCP's `size`, which hosts use to estimate context usage.
- **`isStructuredDocument(text, mimeType)`** (from `/logger`) tells whether the scrubber reads a text as a JSON or TOML
  document of its declared type, the condition for `dropKeys`, `sensitivePaths` and `maskWhenSibling` to apply. A
  consumer whose data needs those rules can withhold a text that does not parse; `scrubByMimeType` still scrubs it as
  text.

### Security

- **Compressed request bodies are rejected (Node2Shell, CVE-2026-111497)**: the body parsers inflated
  `gzip`/`deflate`/`br`
  bodies before auth, exposing Node's vulnerable Brotli decoder to unauthenticated clients.
  `rejectEncodedRequestBodies` now answers any `Content-Encoding` other than `identity` with `415`.
- **Dependency floors raised** so consumers cannot resolve vulnerable versions: `@modelcontextprotocol/sdk` `^1.32.2`,
  `smol-toml` `^1.9.1`.
- **Upstream tokens are never accepted or passed on**, see Breaking. Provider sign-ins use PKCE and a `nonce`, validate
  the
  ID token against the provider's keys, and are tied to the browser that started them by a cookie.
- **Authorization is bound tighter**: codes only work for their client, request and resource; `/authorize/local` only
  accepts a form that matches a pending request; a refresh for another resource is refused; revocation checks the client;
  sign-in pages are never cached; failed logins are audited.
- **A request can no longer add a redirect URI to a named client**: `GET /authorize` appended any allowed URI permanently,
  and the login page then showed that client's name for someone else's address. Clients without a name keep this, as they
  need it after a restart; loopback ports vary anyway. A named client with a changed web callback has to register again.
- **OIDC discovery is stricter**: the document must name its `issuer`, and it must match the configured one. A discovery
  document that names another issuer, or a plain-HTTP issuer outside loopback, is now refused at start.
- **A session belongs to the principal that opened it**: a session id is not a credential, yet any authenticated caller
  who
  knew one could read that session's stream or send requests into it. Requests from anyone else are now answered like an
  unknown session and logged as a security event.
- **Task tools enforce `requiredScopes`**: the check existed only for regular tools, so any caller, anonymous ones
  included, could start a scoped task tool, and `tools/list` showed it to everyone. `createTask` now checks the scopes
  (with the `anonymousScopes` fallback) before a task exists, and the scope-filtered list covers task tools.
- **`anonymousScopes` also gates resources and prompts**: they checked only `extra.authInfo`, which is empty for anonymous
  callers, so `resources/read` and `prompts/get` skipped the check. An item hidden from the list stayed readable by its
  known URI or name.
- **`MCP_AUTH_REQUIRED_SCOPES` takes effect**: `resolveAuthConfig()` only read `[auth].required_scopes`, so a server
  configured through the variable did not require the scopes.
- **Environment booleans are parsed strictly**: anything but `true` read as `false`, so an empty `MCP_AUTH_ENABLED`
  (compose `${VAR}` with the variable unset) beat `[auth].enabled = true` and switched authentication off, and
  `MCP_SCRUB_ENABLED=1` switched scrubbing off. An empty value now means unset, and it no longer overrides the config file
  or fails a setting such as `LOG_DIR`.
- **A discovered config file with a protective part stops the start when invalid**
  (MP-Tool/komodo-mcp-server#191): `[auth]`, `[security]`, the audit trail (`[logging]` `audit_file`, `audit_tool_io`) and
  consumer sections registered with `{ protective: true }`. Discarding such a file could leave a server open because of a
  typo, as it then starts without its auth settings, or quietly stop its audit trail. The message names the part found.
- **Task results are scrubbed**: the scrub sat in the tool's `getTaskResult`, which the SDK never calls; `tasks/result`
  and
  auto-polling read the task store directly, so secrets reached the client unredacted. The session now wraps the store and
  scrubs every result on its way out, and on write for a persistent store. `tasks/get`, `tasks/list` and status
  notifications scrub `statusMessage` too.
- **Thrown errors are scrubbed**: `McpError`s from tools and all errors from task tools, resources and prompts skipped the
  result boundary, and spans exported raw messages and stacks to the OTLP collector. Upstream errors can embed credentials,
  so all of these are now scrubbed.
- **Secrets nested under a sensitive key no longer reach the text block**: the value was masked in `structuredContent`,
  but
  only plain strings were remembered for purging, so the leaves of an object or array stayed in the text rendered from the
  same data. All string leaves are now purged, and masking keeps containers intact so object and array fields still match
  their schema.
- **Masking no longer breaks output schemas**: every value under a sensitive key became a string, so the SDK's
  `outputSchema` validation turned a successful call into an error. In `structuredContent` masked values now keep their
  type (strings the marker, numbers `0`, containers stay). Booleans, null and numbers whose key names metadata (`count`,
  `max`, `ttl`, ...) stay as they are; other masked numbers are also purged from the text block. Logs and audit keep the
  visible marker.
- **Text scrubbing catches more secret formats**, in tool results and logs alike. These passed untouched or partly masked:
  quoted values with spaces, single-quoted keys (how `util.inspect` prints error headers), JSON numbers,
  `scheme://:password@host`, passwords containing `@`, and credentials without a password (`scheme://token@host`, so `git@`
  in a URL is masked too).
- **URL credential scrubbing can no longer be used to stall the server**: the regex restarted at every `://`, so about
  500 kB of `://a:` blocked the event loop for over 30 seconds wherever the text was scrubbed, logs included, and 256 kB
  of URLs that open an IPv6 bracket without closing it took 4 seconds. A scan replaces it that reads every URL once,
  however many a text holds.
- **`/ready` no longer exposes session counts**: the unauthenticated endpoint returned current counts and limits per
  transport, which tell an attacker how much load exhausts the server. The numbers now only appear in the log when
  capacity is reached.
- **Legacy SSE validates incoming messages**: any JSON body reached the protocol layer unchecked and got `202`/`204`, and
  the SDK then logged it in full at error level, so a client could write arbitrary content to the error log; a missing
  body caused a `500`. Invalid messages now get `400`.
- **The audit log no longer loses records**: rotation deleted the oldest file after `LOG_MAX_FILES`, so a loop of rejected
  requests could push real records out; rotation and crashes dropped buffered lines; one write error silenced auditing
  until restart; an unserializable detail lost the whole record. Now writes are synchronous, the trail stays in one
  file the framework never rotates or deletes and reopens when it was moved or deleted, a write failure sends records
  to stderr and retries, and only the detail is lost.
- **Denied calls leave an audit record**: a scope denial reached neither the handler nor the `tool.call` record, so the
  audit trail showed no attempt at all. Tools, task tools, resources and prompts now write `permission.denied` with actor,
  target and missing scopes.
- **A refresh never yields more than the grant**: when none of the requested scopes were left, or the principal had been
  given more since, a refresh handed out whatever the principal was entitled to at that moment. It is now limited to
  what the sign-in granted, narrowed to what the principal still holds. A grant with nothing left ends with
  `invalid_grant`, and new rights need a new sign-in.
- **Filtered lists also hide what a scoped resource template lists**: `resources/list` only knew static URIs, so the
  entries of a template's `list` callback reached callers who could not read them, while `resources/templates/list` hid
  the template.
- **Proofs at the token endpoint cannot use up the DPoP memory of token holders**: one replay cache served both, and
  anyone can present a proof to the token endpoint, made with a key of their own. The two are now remembered apart. A
  flood at the token endpoint still fails closed there, within its rate limit.
- **`oauth_code` is masked like every other listed key**: its segments, `oauth` and `code`, mean nothing alone, so the
  segment check never matched it and the value stayed readable in objects, logs and tool results. A listed key made of
  several segments now counts wherever those segments follow each other (`github_oauth_code`, `OAUTH-CODE`).
- **Private keys are masked wherever they appear**: a PEM, OpenSSH or PGP private key in a compose file, a log or a
  multi-line config value passed through unless it sat under a sensitive key, and a key written as a quoted multi-line
  value kept every line after the first. The body of each block is now masked and its BEGIN and END lines are kept; a
  block cut off before its END line, as in truncated output, is masked to the end. Certificates and public keys stay
  readable. The shape-based passes (JWT, Bearer, Basic, AWS, URL credentials) moved to `utils/scrubbing/value-shapes.ts`
  with them.
- **Secrets are found however a text quotes or escapes them** (GHSA-fqh4-6wx2-4c5h, thanks to ka0n for the report): the
  text scrub was a set of regexes that only understood unescaped, single-level text, and it judged keys differently from
  the object scrub. In the JSON rendering of a tool result a quoted value (`POSTGRES_PASSWORD=\"…\"`), a key on a later
  line (`\nPASSWORD=…`) or a compose entry (`KEY: \"…\"`) stayed readable, everywhere a value with an escaped quote
  (`"a\"b"`), backslash quotes (`\"…\"`) or triple quotes, and lines 2+ of a multi-line dotenv value, the words after
  the first of an unquoted value, and keys such as `apiKeyId` or `hotkey`. Text is now read by a scanner that knows
  quoting, escaping, YAML blocks and Markdown fences, decodes every string literal and scrubs its content as a text of
  its own, and judges each key with the same `isSensitiveKey` decision as object keys. A secret found inside a string
  value now reaches the collector too, so the text rendered from the same data is purged of it. Re-scrubbing serialized
  JSON or TOML no longer breaks its escaping.
- **Documents inside strings are scrubbed with the full policy** (GHSA-fqh4-6wx2-4c5h): a JSON or TOML document carried
  as a string — a config file kept in a field, a resource registered as `text/plain`, a fenced block, a JSON string inside
  another — was scrubbed as text, where `maskWhenSibling`, `sensitivePaths` and `dropKeys` cannot apply, so a value that
  only a sibling flag or a path marks as secret stayed readable. Such a document is now recognised by its content
  (`{…}`/`[…]`, TOML table lines), scrubbed as an object with the same policy, paths counted from the document's root,
  and written back.
- **What any part of a tool result masks is removed from every part** (GHSA-fqh4-6wx2-4c5h): the boundary purged the
  text only of values the structured scrub masked, trying one JSON-escaped form, so a secret the text scrub found stayed
  in `structuredContent` and one found in one text block stayed in the others. A result is now scrubbed in two phases:
  every part is scrubbed and reports what it masked, then every part is purged of all of it — strings in
  `structuredContent`, text blocks, embedded resources, `resource_link` names and descriptions — raw and JSON-escaped up
  to three levels. Each scrub call is consistent within itself too: `password=S … connected with S` masks both.
- **Log lines are scrubbed while their lines are still lines**: the injection guard escaped every line break first, so
  the scrubber saw a message as one long line — a masked value ran on to the end of the whole message and took the
  following lines with it, and a YAML block in a message was not recognised as one. The scrubber now runs first, on
  the file and console output, the message sent to the client, and log notifications; the guard still escapes what is
  written, so one call stays one line.
- **Prompt messages, completion values and resource listings are scrubbed**: they reach the client like tool results,
  and server code fills them from upstream data, but only thrown errors were scrubbed. The messages of one prompt, the
  values of one completion and the entries of one template listing are each scrubbed as one unit; a listed uri is
  scrubbed but never purged. A failing scrub fails the prompt, and completes or lists nothing. `_meta` and annotations
  stay as written: they are protocol metadata, so keep secrets out of them.

### Fixed

**Tool schemas**

- **Tool schemas are portable.** Zod 4 writes `additionalProperties: {}` for a free-form object and `type: ["string",
  "null"]` for a nullable value — valid JSON Schema, but MCP Inspector flags both, and clients that map tool schemas
  onto a single-`type` dialect may reject the tool. `tools/list` now sends `additionalProperties: true` and `anyOf`
  branches with one `type` each; the meaning is the same.

**Sessions and shutdown**

- **Shutdown lets calls in flight finish** (up to 3 seconds) and then closes the sessions. Closing them first cut every
  call
  off from its client, so its answer arrived empty. New sessions get `503` during shutdown.
- **A session no longer expires while a call runs or an event stream is open**: expiry only read when the last request had
  started, so a long call or a client just listening was cut off after the idle timeout (30 minutes by default). Idle time
  now counts from the end of the last open request.
- **Session limits below 200 are valid**: `MCP_MAX_SESSIONS`, `[session] max_sessions` and `session.maxSessions` failed
  against the fixed transport limits. A transport limit that is not set follows the global one (legacy SSE stays at 50 at
  most).
- **Sessions follow `MCP_STATELESS` from the environment and config file**: the builder read only the programmatic option,
  so these settings gave a stateless handler serving stateful sessions: `ToolContext.stateless` was false, and
  `resources/subscribe` succeeded but never delivered an update.
- **Legacy SSE stays off in stateless mode**, whichever source sets either value. It used to run anyway while the log said
  it had no effect, and the warning now also fires for settings outside the code.
- **A session that the limits refuse, or that fails to connect, releases its MCP session.**
- **Shutdown writes `session.close`**: `closeAll()` skipped the record, so every session open at shutdown had a
  `session.open` and no end in the audit trail. It now records them with reason `shutdown`.

**HTTP**

- **HTTPS starts with the `tls` option alone, and with `MCP_TLS_*` or `[transport.tls]` alone.** The option needed the
  variables as well, and the variables alone crashed. `tls` is optional now, and without any paths the server refuses to
  start.
- **A request body that is no JSON gets `400`** with a JSON-RPC parse error, one over the limit `413`. Both were `500`,
  and
  the answer does not quote the body.
- **An unknown or foreign session gets a JSON-RPC error on its `404`**, on `/mcp` and on the legacy SSE message endpoint.
- **A legacy SSE session id on `/mcp` counts as an unknown session.** It ended in a `500`.
- **A legacy SSE connection whose session cannot be created gets a `500`.** It got a `200` and a stream that stayed open
  with no session behind it.
- **`MCP_CORS_ORIGIN` origins pass the Origin check**: the preflight succeeded, then the real request got `403`, because
  that check only knew hosts. The workaround, `MCP_ALLOWED_HOSTS`, also accepted the name as a `Host` header. Configured
  origins now pass by exact match (scheme, host and port) and do not widen the `Host` check. `*` still does not open the
  Origin check.
- **`headersTimeout` takes effect**: at 40 s it sat above the 30 s `requestTimeout`, which also runs while headers arrive,
  so it never fired. A test with a slow client confirms this. It is now 20 s, so slow headers are cut sooner.
- **IPv6 loopback is recognised**: `new URL("http://[::1]:3000").hostname` is `[::1]`, so the `=== "::1"` comparisons
  never
  matched, and client redirects, OIDC discovery and the CORS credential warning treated it as a remote host. All use
  `isLocalHost` now.
- **The OAuth endpoints follow the specifications more closely**: HTTP Basic client authentication works for every grant
  and is announced, every 401 carries a challenge, authorization responses carry `iss` (RFC 9207), and Protected Resource
  Metadata names the endpoint that was asked for. With auth on, a public plain-HTTP issuer is flagged at start.
- **Dynamic client registration refuses redirect targets the server never sends a code to**, with
  `invalid_redirect_uri` (RFC 7591). The rule was applied only after sign-in. So a client registered with `ftp:`, or
  with `claude:` while that scheme was not allowed, got a login page. The person entered their password, and only then
  was the redirect refused.

**Tools, tasks, resources and prompts**

- **Duplicate primitives stop the build**: `build()` only warned ("last registration wins", which was wrong). The SDK then
  threw on every `initialize`, while `/ready` still reported ready; between task tools, or a tool and a task tool, the
  earlier definition was silently replaced. `build()` now throws and names every duplicate.
- **Task tools get the same context as regular tools**: `ctx.auth`, `getCurrentToolContext()` and logs forwarded to the
  client. `elicitConfirmation` works in them.
- **Elicitation, sampling and roots requests reach their client**: a tool's went out on the standalone stream, so a client
  without a GET stream never saw them and `elicitConfirmation` waited out its 300 s timeout. They now use the call's own
  stream, and cancelling the call cancels them. A task's go through the SDK's task queue and `tasks/result`, with the task
  in `input_required` meanwhile. JSON response mode has no stream to use and still needs the GET stream.
- **A task tool that fails to start tells the client why**: the SDK rejected the failure as `-32602 Invalid task creation
  result`, for scope denials as well. The client now gets a task in state `failed`, whose `tasks/result` carries the
  scrubbed reason. It stays in the store for 5 minutes.
- **Resources and prompts answer with the right JSON-RPC code**: the SDK only uses an integer `error.code`, and
  `AppError.code` is a string, so `mcpCode` never reached the client and everything came back as `-32603`. A scope denial is
  now `-32600` and a missing resource `-32002`, as MCP specifies.
- **Prompts without arguments work**: the SDK passes only `extra` when a prompt has no args schema, the binding always
  expected `args` first, and so every `prompts/get` on such a prompt failed with `-32603`.
- **Scope-filtered lists follow the call**: without auth and without `anonymousScopes` (stdio) a scoped capability stays
  listed, as it can be called.
- **One session can no longer push out another's dynamic resources**: the store is shared and evicted the oldest entry of
  any session at its cap, so a session producing many results lost others' still-valid URIs. The cap now frees expired
  entries first, then takes the oldest entry of the session holding the most.
- **The event store is bounded by bytes**: it only counted streams and events, so large tool results could fill the heap
  well below both caps (1000 x 1000). New option `maxBytes`, default 64 MiB. Past it, the stream holding the most loses its
  oldest events, and a client that resumes from one of those gets no replay.
- **The event store's `maxBytes` holds when every new stream is the largest**: the trim stopped at the stream holding
  only the new event, without looking at the others.
- **A failure keeps its reason when the name of what failed holds a secret word**: a tool's error reached the client as
  `Error executing <tool>: <message>`, scrubbed as one text, so for a tool such as `delete_api_key` the scrubber read the
  name as a key and masked the reason. Only the message is scrubbed now. The log lines of a failed tool, prompt or
  completion read `Tool [<name>] failed: …`, `Prompt <name> failed: …` and
  `Completion callback for '<argument>' failed: …`, so the name no longer stands where the scrubber reads a key.

**Authorization server**

- **An `oauth2` provider gets `response_type=code`**: only the presets sent it, so every sign-in through a provider with
  explicit endpoints failed at a provider following RFC 6749.
- **A client's document survives trouble at its site**: a read ahead of time that answered `5xx`, timed out or hit a TLS
  failure dropped the document still held for the client, and with it the client's logins. A definite answer such as
  `404` still drops it.
- **A browser client can read refusals at `/token` and `/revoke`**: DPoP, assertion and `client_credentials` answers
  came before the SDK's CORS layer, so without `MCP_CORS_ORIGIN` the browser hid them, the DPoP nonce included.
- **A key that cannot be imported no longer stops a client's other keys** from being tried, in `private_key_jwt`.

**Configuration**

- **A foreign `config.yaml` in the working directory no longer stops the server** (MP-Tool/komodo-mcp-server#191):
  auto-discovery picks up any such file, and an invalid value in it aborted the start. A file with unknown sections or
  keys, invalid values or broken syntax is now a config error. A discovered file is discarded as a whole, the problems are
  logged as errors and the server starts without it. A file set via `MCP_CONFIG_FILE_PATH` stops the start with all
  problems listed; a missing one still only warns. The keys are strict at every depth of the framework's sections, and at
  the top level of a consumer's plain `z.object()` section; below that, and for `z.looseObject()` or `.catchall()`, the
  consumer's schema decides.
- **Every setting with fixed options accepts them in any case**, in the environment and in the config file:
  `LOG_LEVEL=INFO`,
  `level: INFO` or `MCP_HELMET_FRAME_OPTIONS=deny` (MP-Tool/komodo-mcp-server#191).
- **Configuration errors are shorter and keep their hint** (MP-Tool/komodo-mcp-server#191): the constructor dropped
  `recoveryHint`, so every factory's hint was lost, and env and file validation attached the whole `ZodError` as `cause`,
  which Node prints in full on an uncaught error. The message already lists every issue.
- **An invalid `OTEL_METRIC_EXPORT_INTERVAL` is a configuration error** naming the variable, instead of failing the start
  with a raw error.
- **`NODE_ENV` and `OTEL_LOG_LEVEL` work from every config source**: both were read from `process.env`, which `.env` and
  the
  config file never reach. With `NODE_ENV=production` in `.env`, errors kept logging stacks and context, and
  `[telemetry].log_level` had no effect. The documented default `none` was also wrong, the code always used `warn`: `warn`
  is now the documented default, so failing exports still reach the log.

**Logging and packaging**

- **The retention sweep no longer deletes open log files**: a component that stayed quiet longer than `LOG_RETENTION_DAYS`
  lost its current file, and its stream kept writing to the deleted inode until the next rotation or restart. The sweep now
  only removes rotated files.
- **Log rotation no longer drops lines**: rotation called `destroy()` on the old stream and discarded what it still had
  buffered. In a test with 1000 fast lines only 20 reached the disk. The old stream now flushes first, and `close()` waits
  for it.
- **`require()` and `mcp-server-framework/package.json` work**: the `exports` map only had an `import` condition, so both
  failed with `ERR_PACKAGE_PATH_NOT_EXPORTED`. Each entry now has a `default` condition, and the package is still ESM:
  `require()` needs a Node version with `require(esm)`, which all supported versions have.
- **Published types keep their JSDoc**: `removeComments` also stripped the `.d.ts` files, so consumers saw no
  documentation
  in their editor. The package grows by the comments in the `.js` files as well.
- **The README matches the code**: installation, Node and SDK versions, tool, resource and prompt signatures, the builder,
  config file names and keys, all settings in the environment and in files (the default trace exporter is `otlp`, not
  `none`), the middleware chain, and process error handling were out of date or wrong. Its TypeScript examples now
  compile against the package.
- **A task tool can return what its store holds**: `getTaskResult: async (_args, ctx) => ctx.taskStore.getTaskResult(ctx.taskId)`,
  as the documentation showed, did not compile, because the SDK types stored results as a generic `Result`. The handler
  context now carries a `TaskToolStore` that holds tool results; `storeTaskResult()` takes a `CallToolResult`.
- **Security events name the path a request asked for**: the auth middleware and the Streamable HTTP router are mounted
  at `/mcp`, where Express makes `req.path` relative to the mount point, so a refused request and a request for another
  principal's session were logged and audited with `"path":"/"`. They record the requested path now, without its query
  string.
- **A custom CSP no longer warns that login submissions are unrestricted**: Helmet merges `MCP_HELMET_CSP` into its
  defaults, so `form-action 'self'` stays unless the policy names form-action itself, and the warning on every policy
  without it was wrong. Should Helmet's defaults ever lack form-action, the framework now adds it for a custom policy
  too, as it already did without one.
- **Log lines keep the paths, endpoints and reasons they report**: lines are scrubbed whole, and some put a secret word
  right before `:` or `=`, so the scrubber masked the TLS file paths (`Reading TLS credentials: cert=…, key=…`), the
  OIDC endpoints (`authorization=… token=…`) and the progress token (`token=…`). They are worded without that now.
  `AuthenticationError.invalidToken(reason)` reads `Invalid access token (<reason>)`, so a logged reason stays readable.

### Internal

- One implementation per task, instead of a copy per caller: a thrown value becomes text through `errorMessage()` (50
  copies), HTTP-layer errors go through `sendJsonRpcError()` (four shapes), `formatZodIssues()` (five copies),
  `BoundedMap` for every capped map, `auditActor()` and `authIdentityKey()` for one principal, one ID truncation, one
  default scrubber, one scope calculation, one URI template parser, one YAML/JSON top-level check. Some log lines lose the
  `Error:` prefix the bare `String(err)` left there. `fileValidationFailed`, `ValidationError.formatIssues`,
  `createResultScrubber` and `validateName` are gone; nothing outside called them.
- Both HTTP session handlers share one setup in `transport/session-wiring.ts`; tools and task tools build their context in
  `registry/request-context.ts`; every capability's request runs through `runBoundOperation`, with `checkScopes` and
  `safeComplete` in place of per-registry copies; `registerFromFactory` lives in `BaseRegistry`.
- Config files and programmatic options map to config keys through type-checked tables (`config/option-mapping.ts`).
  `resolveTlsConfig`, `resolveHttpModes` and `resolveSessionLimits` are the one source for what they resolve.
- `createOAuthProviderCore` only wires the authorization server together now; authorization codes, the client store,
  pending
  sign-ins and the credential login are modules of their own. The auth middleware's ways to authenticate share one ending,
  one challenge builder and one header reader; client refusals, `no-store` answers, login redirect pages, refusal texts,
  default scopes, clock tolerance and token digests each have one implementation in `oauth/`. Discovery judges private
  addresses with the same list as the SSRF-safe fetch.
- `bindToSdk` only registers now, and `setupSecurityMiddleware` is split into its CSP, Helmet and CORS parts. Startup
  warnings and errors share one buffer and are replayed in the order they occurred.
- No runtime import cycles remain: `errors/core`, `config` and the Streamable HTTP transport each had one, and the
  transport no longer imports from `auth/`.
- Removed code nothing reaches: `CompositeWriter`, `resetAllRegistries`, `LoggerInitError`, `WriterError`,
  `FormatterError`,
  `logger/core/format.ts`, unused barrels in `logger/writers`, `logger/formatters` and `transport/sse`, the XFF warning in
  the rate limiter (the proxy guard answers first), the `default` branch and `activeSessionCount` of the Streamable HTTP
  transport (the router answers other methods), a header write in `validateProtocolVersion` the SDK never read, and 139
  names internal barrels re-exported for nobody.
- `build:prod` starts from an empty `build/`: `tsc` leaves the output of deleted modules behind, so removed files could
  ship
  with a local `npm pack`. A `prepack` script would not help here, as `.npmrc` sets `ignore-scripts`.
- Corrected comments that had drifted: `MCP_SESSION_*` variables that do not exist, when `onBeforeTelemetryInit` runs,
  and the
  `enableJsonResponse` default (`false`, not `true`). Removed the `as Transport` casts; SDK 1.32 fixed the type mismatch that
  required them.
- The release workflow runs typecheck, lint and build before it creates a release: `ci.yml` ran alongside it, so a broken
  commit with a new version was tagged and published anyway.
- npm publishes the released commit: on `workflow_run` the checkout took the default branch's latest commit, so anything
  merged during the release would have been published under the new version.
- API docs deploy after a release: a release created with `GITHUB_TOKEN` starts no `release` workflows, so the docs only
  ever
  ran by hand. The release workflow now dispatches them.
- Workflow checkouts no longer keep the token in the git config, since none of them pushes, and release notes no longer
  link
  to an `examples/` directory that does not exist.
- Removed more code nothing reaches, found by `knip`: `isSdkInitialized`, `resetServerMetrics`, `createServerMetrics`,
  `TELEMETRY_ENV_VARS`, `getContextValue`, `hasContext`, `withDpopKey`, and re-exports that were only kept alive by the
  larger public API.
- The package build skips `__tests__` entirely: only `*.test.ts` was excluded, so a local test helper would have shipped
  with `npm pack`. The HTTP and HTTPS servers share one `listen()`.
- `HealthRouterOptions.sseEnabled` replaces `SseInfoProvider`, whose session count nothing read any more.
- npm publishes by version only: 1.3.0 goes out under a helper tag that is removed afterwards, and `latest` stays at 1.2.0, so a consumer on `^1.2.0` keeps getting 1.2.0 until it moves to `~1.3.0` itself. Ask for the version you want (`mcp-server-framework@1.3.0`, or a range).
- The scrubbing engine is split by job: `text-scan.ts` reads keys and values in text, `value-shapes.ts` masks what is
  recognised by its shape, `literal-purge.ts` holds what was collected. `kvRegex`, the URL-parameter regex, the four
  JSON regexes, `expandKey` and the patterns compiled per scrubber instance are gone.
- `scrub-toml.ts` gives way to `documents.ts`, format adapters that recognise, parse and write back JSON and TOML.
  `scrubByMimeType`, string values in objects, decoded literals and fenced blocks all take the same path.
- Collected literals are removed in one linear pass, an Aho–Corasick automaton over each literal's raw and escaped forms,
  instead of a `split`/`join` per literal and form; thousands of literals cost little more than one.

### Dependencies

- Security updates: `proxy-addr` 2.0.8 (critical), `body-parser` 2.4.0, `qs` 6.17.1, `fast-uri` 3.1.9, `hono` 4.13.23,
  `@hono/node-server` 2.1.11, `ip-address` 10.7.5, `@grpc/grpc-js` 1.14.7; dev: `vite`, `vitest`, `markdown-it`,
  `source-map-js`, `brace-expansion`.
- In-range refresh: `express` 5.3.0, `helmet` 8.3.0, `express-rate-limit` 8.7.2, `jose` 6.2.14, `yaml` 2.9.1, `eslint`
  10.14.0
  and plugins, `typedoc` 0.28.20, `prettier` 3.9.10.
- Still open: dev-only `minimatch` < 11.0.1, through `typedoc` and `typescript-eslint`. `npm audit --omit=dev` is clean.
- OpenTelemetry on one release line: `sdk-node` was on 0.221 and the exporters and instrumentations on 0.219, which
  installed a second copy of `core`, `resources` and the exporters. All are now pinned to 0.222.0 / 2.11.0
  (`instrumentation-express` 0.70.0): `sdk-node` pins its own dependencies exactly, so any range lets a second copy back
  in, and its types then no longer fit. 0.222.0 also masks secret query parameters on incoming spans
  (GHSA-3v2p-hm54-8qcq): with telemetry on, the query string of a request to the server reached the tracing backend
  as it was, signatures included.
- `@types/express` is a regular dependency: the public `.d.ts` files import `express`, so a consumer without it and with
  `skipLibCheck: false` got `TS7016` errors.
- Dev: `fast-check` 4.11.0, for property-based tests of the secret scrubber.

## [1.2.0] - feat: fail-closed secret scrubbing, unified auth factories, anonymous scope gating, server branding

### Added

- **Request=>response audit trail on every `tool.call`**: the per-call audit entry now reconstructs
  *what was requested, what was affected, and what came back*. It carries a top-level `requestId`
  (`AuditEvent.requestId`) so a tool call and its related `permission.*` / `confirmation.*` entries
  stitch into one trail, plus a `detail` with the **scrubbed request args** and a **result summary**
  (`isError`, content counts). Depth is set by `LOG_AUDIT_TOOL_IO` / `createServer({ auditToolIo })`:
  `off` (outcome + affected only) | `summary` (**default**) | `full` (adds the scrubbed, size-bounded
  result `structuredContent`). Consumers attach domain detail — most importantly **which resources
  were affected** — via the new `ToolContext.recordAuditDetail(detail)` hook (array-valued keys append,
  so repeated `{ affected: [...] }` calls accumulate). Everything written is secret-scrubbed with the
  configured scrubber, or a base scrubber when result scrubbing is disabled, so the audit **never
  records unscrubbed I/O**; resource ids/names stay readable.
- **`MCP_BASE_URL` — public base URL of the server (`[transport].base_url`)**: one setting for the
  externally reachable URL (scheme + host + optional port, e.g. `https://mcp.example.com`) when the
  server runs behind a reverse proxy or on a domain. `deriveServerBaseUrl()` now prefers it (falling
  back to `MCP_TRANSPORT` + `MCP_BIND_HOST` + `MCP_PORT` when unset), so it flows to the OAuth
  `serverUrl`/`issuerUrl` and redirect URLs, to the RFC 9728 Protected Resource Metadata URL
  (`{base}/.well-known/oauth-protected-resource`), and to the DNS-rebinding allowed-hosts (its host is
  trusted automatically — no need to also list it in `MCP_ALLOWED_HOSTS`). Trailing slash normalized.
- **Friendlier duration units in config** (`parseDuration` / `DURATION_REGEX`): time settings that
  accept human-readable durations (`MCP_RATE_LIMIT_WINDOW_MS`, `OTEL_METRIC_EXPORT_INTERVAL`, and any
  consumer using `durationSchema`) now also accept spelled-out unit aliases — `sec`/`secs`/`seconds`,
  `min`/`mins`/`minutes`, `hr`/`hrs`/`hours`, `day`/`days`, `week`/`weeks`, `msec(s)`/`millisecond(s)` —
  alongside the short forms `ms`/`s`/`m`/`h`/`d`/`w`. So `"1min"` and `"2hrs"` parse, not just `"1m"`
  and `"2h"`. `formatDuration` still emits the canonical short units.
- **TOML is scrubbed AS AN OBJECT** (`scrubTomlContent`, wired into `scrubByMimeType`): content whose
  mimeType contains `toml` is now parsed, run through `scrubObject` and re-serialized, exactly like the
  existing JSON branch. Text redaction cannot express the declarative rules — `dropKeys`,
  `sensitivePaths` and `maskWhenSibling` all need real structure — and its `key=value` pattern
  simultaneously mangles allowlisted flags (`is_secret = true` became a masked string, which alone is
  enough to stop a config document from parsing). Unparseable content falls back to the text scrub, so
  a mislabelled payload is still redacted. Consumers that hand structured content to a registry should
  declare its real mimeType: `text/plain` silently downgrades it to regex redaction.
- **`optionalBooleanFromEnv` is exported** from the package root and the `utils` barrel, alongside the
  existing `booleanFromEnv`. Consumers layering their own switch over a framework one need the
  tri-state (`undefined` when unset) to tell "not configured" from an explicit `false`.

### Fixed

- **`MCP_STATELESS` / `[transport].stateless` actually take effect now**: the handler selection read
  `options.transport.stateless` — the programmatic option — while every neighbouring setting
  (`MCP_JSON_RESPONSE`, `MCP_TRUST_PROXY`, `MCP_CORS_ORIGIN`) was resolved from `getFrameworkConfig()`.
  `applyConfigOverrides()` folded the programmatic value *into* the config chain but nothing read it
  back, so the environment variable and the config-file key were settable and documented yet entirely
  inert: the server stayed stateful, kept issuing session ids and kept rejecting requests without an
  `Mcp-Session-Id` header. Both the handler selection and the stateless-mode startup warnings now
  resolve through the config chain like their neighbours. Stateless mode behaves as documented again
  (no session ids, `GET`/`DELETE` → 405); stateful mode is unchanged.
- **Configuration errors are readable again**: `parseFrameworkEnv` called `schema.parse()` and let the
  raw `ZodError` escape, so a single mistyped variable aborted startup with a stack trace whose first
  line pointed into `node_modules/zod` — the actual message ("MCP_PORT: Expected number, received nan")
  was buried below it. Every other validation boundary already converts Zod errors first; config
  *files* even had a dedicated `ConfigurationError.fileValidationFailed`. The environment path now has
  its counterpart, `ConfigurationError.envValidationFailed`, and reports each offending variable by
  name — including cross-field constraints, which list both variables involved.
- **`ToolContext.sessionId` is now set for stdio too**: the SDK derives every request's
  `extra.sessionId` from `transport.sessionId` — an optional field on the generic `Transport`
  interface that `StdioServerTransport` never populates. The framework already created a session
  (with an id) for stdio, but that id never reached the tool context, so `sessionId` was defined
  for HTTP transports and `undefined` for stdio alone. Anything keyed on it degraded silently
  there — most visibly the `DynamicResourceRegistry`, which meant a consumer could not offload
  large payloads to `ephemeral://` links on the very transport most clients use, even though
  `resources/read` works perfectly well over stdio. `startStdioTransport` now assigns the
  session's id to the transport before connecting, so the invariant "every request carries its
  session id" holds for all transports.

### Fixed (scrubbing engine)

- **`scrubObject` no longer destroys `Date` values**: a `Date` was walked as a plain record and came
  back as `{}`. Value objects that serialize to a primitive now pass through untouched — which is also
  what keeps `TomlDate` intact on the new TOML path.
- **Shared references are no longer reported as `"[Circular]"`**: the cycle guard marked every visited
  node for the whole traversal, so a diamond — the same object reachable by two paths, e.g. one tag
  object on two resources, or one `Date` in two fields — collapsed into the string `"[Circular]"` on
  its second occurrence instead of being scrubbed. The guard now tracks only the current path, and a
  per-walk memo keyed by node and path scope computes each distinct pair once, so the walk stays
  linear in the size of the graph rather than in the number of paths through it. Genuine cycles are
  still detected. The memo is sound because `sensitivePaths` match on suffixes: only the last
  `longestRule - 1` path segments above a node can influence its subtree, and with no path rules
  configured the path cannot influence anything at all.
- **`allowKeys` is honored in the flat-text `key=value` pass**: the pattern matches the sensitive
  *fragment*, so `secret` inside `is_secret` triggered redaction even when `is_secret` was explicitly
  allowlisted. The pass now widens the match to the surrounding compound key before consulting the
  allowlist (a linear character scan — the pattern itself is unchanged, so no added backtracking
  cost). Exact-match semantics still hold: allowlisting `secret` does not exempt `webhook_secret`.
  One narrow exception remains by design: the URL-query-parameter pass runs first and matches bare
  base names, so `?secret=x` stays masked even when `secret` is allowlisted, while `secret=x` in
  plain text does not — over-redaction, the safe direction.

### Changed

- **`validateProtocolVersion` — spec-correct MCP protocol negotiation over HTTP**: the middleware now
  **exempts the `initialize` request** (its version is negotiated in the JSON-RPC body by the SDK, not
  the header — passing it through untouched is what lets auto-negotiation work with clients like MCP
  Inspector v2), and assumes the SDK's `DEFAULT_NEGOTIATED_PROTOCOL_VERSION` (`2025-03-26`) instead of a
  stale hardcoded `2024-11-05` when a *non*-initialize request omits the `MCP-Protocol-Version` header.
  Unsupported header versions on post-init requests are still rejected with `400`.
- **RFC 9728 metadata URL is derived, not configured**: removed the standalone
  `MCP_AUTH_RESOURCE_METADATA_URL` env var / `[auth].resource_metadata_url` file key and the
  `AuthOptions.resourceMetadataUrl` override. The Protected Resource Metadata URL is now always built
  from the issuer origin (which comes from `MCP_BASE_URL`) as
  `{origin}/.well-known/oauth-protected-resource`. `MCP_AUTH_REQUIRED_SCOPES` is unaffected.

- **`filterTools` — prune the registered tool surface (`createServer({ filterTools })`)**: a predicate
  `(tool: ToolDefinition) => boolean` applied once at build time to the collected tools. Tools it
  rejects are never bound to any session — absent from `tools/list` and not callable, for every
  request. Intended as an operator knob to shrink a client's context/token load (e.g. by
  `_meta.category` or name). Purely **subtractive**: it can only remove tools, never expose more, so it
  composes safely with `anonymousScopes` and any per-request scope/permission gating (those still apply
  to whatever remains). The framework does not interpret tool metadata — the consumer supplies the
  semantics. `undefined` (default) registers all tools. Logs `registered X of Y` (with removed names at
  debug) when it prunes anything.
- **`anonymousScopes` — scope-gate unauthenticated traffic (`createServer({ anonymousScopes })`)**:
  by default a request that carries no `authInfo` bypasses scope RBAC entirely (scope enforcement and
  the scope-filtered list handlers both no-op without a token). Setting `anonymousScopes` treats an
  anonymous request as holding exactly that scope set: a tool/resource/prompt is listed and callable
  only when its `requiredScopes ⊆ anonymousScopes`; everything above the granted set is hidden from
  the `*/list` response and rejected with `AuthorizationError` on call. It never fabricates an
  identity — `ToolContext.auth` stays `undefined` for anonymous requests, so a consumer's own
  auth-derived logic is unaffected — and authenticated requests always use their real token scopes.
  Intended for servers that run without per-user auth on a network transport: grant a read-only scope
  so an open deployment is read-only. Omitted (default) preserves unrestricted anonymous access.
- **Central tool-result secret scrubbing (`scrubToolResults`, default ON)**: every tool and
  task-tool `CallToolResult` now passes a single redaction boundary between the handler and the
  SDK — the one place all results cross before they reach the client transcript and the model
  provider. `structuredContent` is scrubbed recursively; `text`, embedded-resource `text`, and
  `resource_link` string fields are scrubbed as text; binary payloads (`image`/`audio` `data`,
  resource `blob`) pass through verbatim so base64 is never corrupted. `isError` results and the
  `McpError` wrap message are scrubbed too (upstream errors embed API responses). **Fail-closed**:
  if scrubbing itself throws, the result is withheld and replaced by a generic error carrying zero
  fragments of the original. Configure via `createServer({ scrubToolResults })`: `true`/omitted →
  base heuristics, `false` → off, `{ additionalKeys, allowKeys }` → extend/exempt keys. Tools
  whose purpose is returning a secret (e.g. a create-API-key tool) opt out individually via
  `defineTool({ scrubResult: false })` — document the exposure in the tool description.
  Unknown/future content-block types are scrubbed as objects rather than passed through
  (fail-closed; only the known binary types `image`/`audio`/resource-`blob` pass verbatim).
- **`DynamicResourceRegistry` scrub-on-register (`scrub` option, default ON)**: offloaded
  resources bypass the tool-result boundary (they are served later via `resources/read`), so
  string content is scrubbed when it is registered — secrets never sit in the store. `Uint8Array`
  content passes through verbatim. Accepts the same `boolean | SecretScrubberOptions` shape;
  a scrub failure makes `register()` throw (fail-closed: callers that fall back to inlining get
  the boundary scrub instead).
- **`SecretScrubberOptions` with `allowKeys`**: `new SecretScrubber({ additionalKeys, allowKeys })`
  — `allowKeys` exempts exact key names (case-insensitive) from key-based redaction, for
  false-positive keys like `public_key` that contain a sensitive fragment but are not secrets.
  Exact match only, so an allowlist entry like `key` can never exempt `api_key` wholesale; values
  of allowlisted keys still pass the string/value-shape scrubbing. Scope: `allowKeys` applies
  wherever the full key name is known (object keys, JSON pairs); the flat-text `key=value` and
  URL-param passes may over-redact allowlisted compound keys — the safe direction. The legacy
  `new SecretScrubber(additionalKeys)` array form keeps working.
- **`additionalKeys` now apply to the flat-text passes too**: the `key=value` and URL-query-param
  patterns are compiled per scrubber instance (base keys + regex-escaped `additionalKeys`) instead
  of once at module load from the base list only — previously a consumer-declared key was redacted
  as an object key and in JSON text but silently NOT in env-block strings (`MY_CUSTOM=secret`),
  its primary use case. Instances without `additionalKeys` share the precompiled default patterns.
- **Declarative domain-redaction rules** (`SecretScrubberOptions`): consumers now DECLARE
  redaction policy instead of writing bespoke masking code — `dropKeys` (field removed entirely,
  e.g. bulky post-interpolation deploy artifacts), `sensitivePaths` (dot-path suffixes masked —
  keys innocuous by NAME but secret in CONTEXT, e.g. `endpoint.params.url`; array elements keep
  their parent's path), and `maskWhenSibling` (mask named keys when a sibling flag matches, e.g.
  `{ sibling: "is_secret", keys: ["value"] }`; the flag key itself is implicitly allowlisted).
  Explicit rules win over `allowKeys`.
- **Value collector — object rules reach rendered text**: `scrubObject(obj, collector?)` reports
  every masked/dropped string leaf (min length 4), and the tool-result boundary purges exactly
  those literals (plain and JSON-escaped form) from all text blocks of the same result. Text is
  rendered from the RAW object in handlers before the boundary runs — without this, a path/
  sibling/drop rule would sanitize `structuredContent` while the same value survived in the
  rendered text. Also strengthens the generic pass: heuristically masked values now vanish from
  markdown shapes no text regex matches.
- **`DynamicResourceRegistry` scrubs JSON as JSON**: registered content with a JSON mime type is
  parsed, scrubbed via `scrubObject` (all declarative rules apply with structural fidelity —
  a text regex could never drop a nested field), and re-serialized; unparseable/non-JSON content
  falls back to the text scrub.
- **`createSecretScrubber(config)` + `SecretScrubberConfig`**: the shared
  `boolean | SecretScrubberOptions → SecretScrubber | undefined` factory, exported from
  `mcp-server-framework/logger` and used by both the tool-result boundary and the
  dynamic-resource registry (one config shape, one resolution).
- **MCP log notifications scrub with the configured instance**: `logger.*()` calls inside a tool
  handler that are forwarded to the client as `notifications/message` are now scrubbed with the
  same `scrubToolResults`-configured scrubber as tool results
  (`mcpLogger.createContextLogger(handler, scrubber?)`) — previously only the base heuristics
  applied there, so a consumer-declared `additionalKeys` secret could reach the client transcript
  via a log line while being redacted in the tool result. With result scrubbing disabled, log
  notifications still fall back to the base scrubber — they never fall open.
- **JSON key/value pass in `SecretScrubber.scrub()`**: rendered JSON (`"webhook_secret": "…"`,
  plain and `\"`-escaped) is now redacted in text — the existing `key=value` / `key: value` pass
  cannot match JSON's quoted keys. Callback-based, so `additionalKeys`/`allowKeys` apply to text
  scrubbing as well.
- **`elicitConfirmation(options)` — user confirmation via MCP Elicitation**: Asks the human
  operator to approve an action through the client's elicitation UI (`elicitation/create`) before
  the server executes it. The prompt carries no form fields — the client's **accept** action is
  the approval (a single click), so there is no separate checkbox to tick. Configurable
  `timeoutMs` (default `DEFAULT_CONFIRMATION_TIMEOUT_MS` = 5 min, up from the SDK's 60 s request
  default) — humans need longer than a machine call. Never throws; every failure mode maps to an
  explicit `ElicitConfirmationOutcome` (`accepted` / `declined` / `cancelled` / `timeout` /
  `unsupported`) so callers can implement their own fail-open/fail-closed policy. Reads the
  ambient `ToolContext` from AsyncLocalStorage by default (works from anywhere inside a tool
  handler); a `context` override is available for tests. Clients that advertise the `elicitation`
  capability without the `form` sub-capability (the SDK rejects those before sending) fold into
  `unsupported` rather than surfacing an error.
- **`booleanFromEnv` exported from the package root**: The strict boolean env-var schema helper
  (only `"true"` maps to true; native booleans pass through) was previously only available via
  internal subpaths, while `parseEnvBoolean` was already public. Consumers defining their own env
  schemas can now use the same convention as the framework.
- **`SecretScrubber` + `REDACTED_VALUE` exported from `mcp-server-framework/logger`**: consumers
  scrub secrets out of their own payloads (e.g. MCP tool output before it reaches the client
  transcript) with the same engine and redaction marker the framework uses for logs.
  `REDACTED_VALUE` is public alongside it so consumers' bespoke masking can present one consistent
  marker instead of duplicating the constant.
- **`configureLoggerFromEnv({ name?, version? })` exported**: applies the resolved `LOG_*` /
  `MCP_TRANSPORT` config to the global logger — the same bridge `createServer()` runs internally,
  now reusable so consumers that log during bootstrap (before `createServer()`) get consistent
  formatting instead of a few bare-format lines first. Safe to call more than once (the previous
  file streams are disposed before reapplying).
- **CI typecheck/lint/build gate + `SECURITY.md`**: PRs and pushes to `main` now run `tsc`,
  `eslint`, and a production build in CI (`.github/workflows/ci.yml`) — previously no workflow
  verified the codebase before publish. Added a `SECURITY.md` vulnerability-disclosure policy
  (GitHub private reporting), addressing an OpenSSF Scorecard check the repo's existing
  `scorecard.yml` workflow already evaluates.
- **`title?`/`icons?` on `CreateServerOptions` / `ServerOptions` — MCP-spec server branding**:
  Threaded through to the SDK's `Implementation` object returned during `initialize`, so MCP
  clients can display a human-friendly name and icon distinct from the machine-readable `name`.
  Added `iconFromFile(filePath, mimeType, options?)` (new: `mcp-server-framework`) as a reusable
  primitive — reads a local image file synchronously and returns an `Icon` with the bytes embedded
  as a base64 `data:` URI, which works identically across stdio and HTTP transports since the icon
  travels inline in the JSON-RPC response (no separate asset serving needed). Files over 1 MB are
  rejected with a `ConfigurationError` — the encoded icon is embedded in every `initialize`
  response, so an oversized file (e.g. a mistaken path) would bloat every session handshake.
  `Icon`/`Icons` re-exported from the SDK for consumers building entries by hand.
- **`configureHttpApp?: (app: Application) => void` on `CreateServerOptions` / `ServerOptions`**:
  Optional hook to register additional Express routes on the MCP HTTP server. Runs after base
  security middleware (Helmet, DNS rebinding, rate limiting) and before health, metrics, and MCP
  transport routes are mounted. Useful for OAuth callback endpoints (`/auth/google/callback`),
  custom health routes, or any server-side HTTP handler that shares the MCP host. Ignored in
  stdio mode.
- **`AuthContext`, `createAuthContext`, `ANONYMOUS_AUTH`** exported from the main package: The
  auth context type and its factory are now part of the public API. `ANONYMOUS_AUTH` is the
  canonical unauthenticated context sentinel. Previously these were only accessible via internal
  subpaths.
- **`onClientConnected` receives `auth?: AuthContext`**: The `ServerLifecycleHooks.onClientConnected`
  callback now receives the session's `AuthContext` as an optional second argument. Populated
  whenever `options.auth` is configured and the session was established with a valid token;
  `undefined` for unauthenticated sessions or stdio mode. Existing zero-argument / one-argument
  callbacks continue to work unchanged.

- **`createOAuthProvider(config | config[], options)` — unified OAuth provider factory**: Replaces the two
  separate factories (`createUpstreamOAuthProvider`, `createOidcProvider`). Config is a discriminated
  union on `type`: `"github" | "google" | "oidc" | "oauth2"`. GitHub and Google require only a
  `clientId`/`clientSecret`; `"oidc"` performs automatic endpoint discovery from the issuer URL;
  `"oauth2"` is the explicit-endpoints escape hatch for arbitrary providers. Pass an array of configs to
  enable multi-provider mode — users see an auto-rendered provider-selection page when no `?provider=`
  parameter is present.
- **`ProviderContext` hook context**: `mapUserInfo` and `onTokenExchanged` now receive a `ProviderContext`
  (`{ type, name, issuer? }`) as their first argument. `ctx.type` is a stable discriminant for switch
  statements; `ctx.name` is the unique routing key. This fixes a latent bug where the internal
  `oidc:<issuer>` routing name leaked into hook arguments when using `createOidcProvider`.
- **`authInfoExpiry(ttlSeconds?, nowMs?)` helper**: Returns a correctly-shaped expiry timestamp in epoch
  seconds, compatible with the SDK's bearer-auth token validation. Exported from the main package.
- **New types**: `OAuthProviderConfig`, `GithubProviderConfig`, `GoogleProviderConfig`,
  `OidcProviderConfig`, `OAuth2ProviderConfig`, `CreateOAuthProviderOptions`, `OAuthProviderResult`,
  `OAuthProviderType`, `ProviderContext`, `MapUserInfo`, `OnTokenExchanged` — all exported from the main
  package for fully typed consumer configuration.

- **`createAuthMiddleware(options)` — unified auth middleware**: Replaces `createBearerAuth` and
  `createCustomHeaderAuth` with a single factory driven by two orthogonal options. `tokenSource`
  controls where the token is read from (`"bearer"` for `Authorization: Bearer` or
  `{ header: "X-API-Key" }` for a custom header). `enforcement` controls what happens on
  missing/invalid tokens: `"required"` (default) rejects with 401/403; `"optional"` calls
  `next()` without setting `req.auth`, allowing anonymous access alongside authenticated
  requests from one route definition. The `required` + `bearer` combination delegates to the
  SDK's `requireBearerAuth` to keep RFC 6750 / RFC 9728 `WWW-Authenticate` discovery intact.
- **`extractBearerToken(authHeader)` helper**: Extracts the token string from a well-formed
  `Authorization: Bearer <token>` header value. Returns `undefined` for missing, malformed, or
  non-Bearer headers. Exported from the main package.
- **`onAuthenticated` hook on `AuthMiddlewareOptions`**: Optional async callback invoked after
  successful token verification. Its return value is merged into `req.auth.extra`, making
  consumer-specific context (user ID, role, tenant) available to route handlers without a
  separate middleware. Hook errors are logged and swallowed — a failing hook never rejects a
  valid session.
- **`AuthTokenSource`, `AuthEnforcement`, `AuthMiddlewareOptions`**: New types exported from
  the main package for typed middleware configuration.

- **`ReadinessConfig.checkTimeoutMs` / `HealthRouterOptions.checkTimeoutMs`**: Bounds how long
  `/ready` waits for a consumer-provided `readinessCheck()` before returning `503`. Prevents a
  stalled dependency (e.g. a hung DB connection) from blocking the endpoint indefinitely and
  delaying Graceful Shutdown. Defaults to `5000`ms. The deadline timer is cleared as soon as the
  check settles — readiness probes fire frequently (container orchestrators poll every few
  seconds), so a lingering timer per probe would accumulate and delay process exit on shutdown.
- **HTTPS server enforces a TLS 1.2 floor**: `startHttpsServer()` now sets `minVersion: "TLSv1.2"`
  on the TLS context, rejecting legacy TLS 1.0/1.1 handshakes.
- **`resolveAuthConfig()` + `toOAuthProviderConfigs()` — declarative `[auth]` config-file support**:
  Turns a config-file `[auth]` section (master switch + a `[auth.providers.<name>]` table) into the
  `OAuthProviderConfig[]` consumed by `createOAuthProvider`, plus the resolved `enabled` flag and the
  optional `/mcp` `required_scopes`. The master switch honours `MCP_AUTH_ENABLED` (env var or `.env` file —
  now resolved through `getFrameworkConfig()`, like every other framework env var, instead of reading
  `process.env` directly) → `[auth].enabled` (file) → an optional `resolveAuthConfig({ defaultEnabled })`
  argument → "enabled when at least one provider is configured". The `defaultEnabled` override lets a
  consumer with a non-provider login method (e.g. local username/password) default auth *on* even with
  zero OAuth providers configured, without changing the framework's own default for other consumers.
  Provider entries accept `id`/`secret` aliases alongside `client_id`/`client_secret` and infer `type`
  from the table key when omitted. Exposed via `ResolvedAuthConfig`, `AuthProviderInput`.
- **`AuthOptions.enabled` — master switch for authentication**: When `false`, the framework mounts
  neither the auth middleware nor the OAuth routes on any transport route (SSE and `/mcp` share the
  same auth middleware instance now, built once). Treated as `true` when omitted. Lets a consumer
  pass a fully-resolved auth config but keep it inert, and guards against accidentally serving
  authenticated routes when auth was meant to be off.
- **`localLogin` — username/password login alongside OAuth on the unified login page**: Configure a
  `verify(username, password)` callback on `CreateOAuthProviderOptions.localLogin`; a successful
  verification mints a session through the same authorization-code/PKCE machinery as an OAuth login,
  so a local login is exactly as isolated as an OAuth one. May be the only login method (no OAuth
  providers required). Mounted at `POST /authorize/local` (via `AuthOptions.localLoginHandler`).
- **`renderLoginPage` — custom login page branding**: Pass a `LoginPageRenderer` (`renderSelectionPage`
  / `renderSuccessRedirectPage`) to `createOAuthProvider` to replace the framework's generic,
  neutral-themed (light/dark) login page with an application-branded one. Exposed via
  `LoginPageRenderer`, `SelectableProvider`, `LocalLoginForm`.
- **`createBrowserOAuthLogin()` — interactive browser OAuth/OIDC login**: A generic
  Authorization-Code-with-PKCE flow for stdio-mode servers (or any server needing the operator to
  log in via a browser). Supports a generic OIDC issuer, Google, and GitHub; reuses the framework's
  cached, SSRF-guarded `getOidcDiscovery()`. Returns the validated upstream provider token
  (OIDC/Google `id_token` or GitHub `access_token`) with its identity claims — no token minting or
  consumer-specific credential mapping baked in. `registerCallbackRoutes(app)` mounts the
  `GET /auth/:provider/callback` handlers (designed for the `configureHttpApp` hook). Exposed via
  `BrowserOAuthLogin`, `BrowserOAuthConfig`, `BrowserOAuthResult`, `BrowserOAuthProvider`.
- **`deriveServerBaseUrl()` helper**: Computes this server's public base URL from the transport
  config (`MCP_TRANSPORT`/`MCP_BIND_HOST`/`MCP_PORT`), rewriting a wildcard bind host to `localhost`.
- **`jwks_uri` on `OidcDiscoveryDocument`**: The discovery document now carries the provider's JWKS
  URI, enabling ID-token signature validation.
- **`defineAuthExtra<T>(guard)` — typed `auth.extra` binding**: A small read/write codec for the
  consumer-defined `extra` payload carried on `AuthInfo` / `AuthContext` / `ToolContext.auth`.
  Replaces ad-hoc `auth.extra["x"] as string` casts and reads uniformly across stateful
  (`session.auth`) and stateless (`ToolContext.auth`) contexts. Exposed via `AuthExtraBinding`,
  `HasAuthExtra`.
- **`createIdentityStore<T>(options)` + `authIdentityKey(auth)` — identity-scoped binding**: A
  get-or-create cache keyed by a stable user identity, for binding per-user state (e.g. a downstream
  service connection) and reusing it across requests in **both stateful and stateless** transports.
  Concurrent creates for one key share a single in-flight factory; entries fall out via idle TTL, LRU
  cap, and explicit `evict()` (with an `onDispose` hook). `authIdentityKey()` derives a stable key
  from an `AuthContext` or `ToolContext.auth`. Exposed via `IdentityStore`, `IdentityStoreOptions`,
  `AuthIdentitySource`.
- **`getCurrentToolContext()` — AsyncLocalStorage-backed tool context accessor**: Returns the
  `ToolContext` for the currently executing tool call from anywhere in the call stack (helpers,
  connection managers, etc.) without threading it through as a parameter. `undefined` outside a tool
  handler.
- **Acting user identity in log output**: `LogContext.user` (human-readable username/email) is now
  shown in the text-formatter log prefix (`u:<user>`). Tool execution derives it from the
  conventional `username` field on `auth.extra`, falling back to the token's `clientId`.
- **`ToolContext.auth.extra` is now populated for stateless tool calls**: previously hardcoded to
  `undefined`; now carries the same `onAuthenticated`-hook result as `session.auth.extra` does for
  stateful sessions.
- **Observability parity for task tools**: `createTask`/`getTask`/`getTaskResult` are now wrapped in
  the same tracing span, request-duration metric, and debug/error logging as regular tool calls —
  previously only synchronous tools had this instrumentation.
- **`logAuditEvent()` — parallel JSON-Lines audit trail, on by default**: A security/activity log
  written to a dedicated file (one JSON object per line), in parallel to the normal application logs
  and independent of `LOG_LEVEL`. `LOG_AUDIT_FILE` (or `[logging].audit_file`) overrides the
  destination; when unset, events land in `<LOG_DIR or the framework's default log dir>/audit.log`
  (see `resolveAuditFilePath()`) — the trail is always active, not opt-in. Emitted for tool calls
  (`tool.call`), session lifecycle (`session.open`/`session.close`), and security events (denied
  auth, DNS-rebinding rejections, rate-limit hits). Exposed via `AuditEvent`, `AuditActor`,
  `AuditCategory`, `AuditOutcome`, `resolveAuditFilePath`.
- **`createInMemoryEventStore()` — bounded `EventStore` for stream resumability**: Replaces the
  re-export of the SDK's example `InMemoryEventStore`, which the SDK itself documents as "not for
  production use": it never evicts anything (unbounded memory growth), replays by sorting *every*
  event ever stored across *all* streams on every reconnect, and recovers a stream ID by splitting
  the event ID on `_` — which silently breaks for the SDK's own standalone GET SSE stream (whose ID
  is the literal string `_GET_stream`). The framework's implementation keeps one bounded,
  insertion-ordered event log per stream plus a flat event-to-stream index, so replay only touches
  the relevant stream (O(events since `lastEventId`), not a global sort) and no ID is ever parsed.
  Bounded by `maxEventsPerStream` and `maxStreams` (oldest/least-recently-written evicted first,
  default 1000 each) plus an idle `ttlMs` sweep (default 5 minutes). Exposed via
  `InMemoryEventStoreOptions`, `InMemoryEventStoreResult`. **Breaking rename** for existing
  consumers: replace `new InMemoryEventStore()` (from the SDK's `examples/` path) with
  `createInMemoryEventStore()` (from `mcp-server-framework`). Messages are stored by value
  (`structuredClone`), so later mutation of a caller's message object can never alter what a
  replay delivers. `evictStreams(predicate)` supports bulk eviction (used by the framework to
  reclaim a closed session's streams promptly, see below). `dispose()` stops the idle-sweep
  timer and is now called automatically on server shutdown when `transport.eventStore` was
  provided.
- **`apiAccessLog` middleware — HTTP access logging**: Logs one line per request (method, path,
  status, duration) to the `"api"` file-log component — previously an empty, unused stream slot
  (`api.log` alongside `server.log`, both created eagerly but only `server.log` was ever written
  to). Mounted first in the Express pipeline, so requests rejected later by DNS-rebinding
  protection, auth, or rate limiting are still captured. Also populates the existing `HttpContext`
  (`method`/`path`/`statusCode`/`durationMs`) for JSON-format consumers. Deliberately separate
  from `logAuditEvent()`/`audit.log` — mirroring all traffic there, including health/metrics
  polling, would flood the audit trail with low-value noise. Query strings are never logged (OAuth
  flows carry `code`/`state` there). Internal middleware, automatically applied — not part of the
  public API surface.

### Dependencies

- Added **`jose`** (`^6.2.3`) for OIDC ID-token (JWKS) validation in the browser login flow.
- **OpenTelemetry packages moved to `optionalDependencies`**: the SDK, exporters, and
  instrumentation packages (`@opentelemetry/sdk-node`, `sdk-metrics`, the exporters,
  `instrumentation-http`/`-express`, `resources`, `semantic-conventions`) are already loaded
  exclusively via dynamic `import()` (never at module-parse time — see `telemetry/sdk.ts`), so
  moving them out of `dependencies` lets a stdio-only install skip ~15-20 MB with
  `npm install --omit=optional`; telemetry degrades gracefully when absent, as already designed.
  `@opentelemetry/api` stays a regular dependency — its types are re-exported from this
  package's public surface (`Span`, `SpanKind`, etc.), so it must always resolve. README and the
  `sdk.ts` module doc previously described this dependency split incorrectly (as "peer
  dependencies"); both now match the real `package.json` classification.

### Fixed

- **Log files kept appending across a `configureLogger()` reconfigure**: resources were reset via
  a fire-and-forget `resetLoggerResources()`, which nulled the global handle only after its async
  close completed — a line logged in that window hit the already-closing stream and was dropped.
  In practice, this showed up as existing log files silently no longer being written to on
  startup. The handle is now nulled synchronously so the next log call opens a fresh writer (in
  append mode) right away; an unchanged reconfigure is now also a no-op instead of reopening the
  files.
- **`FileWriter` rotation no longer corrupts the replacement stream**: rotating a component whose
  stream still had a buffered write surfaced a late `ERR_STREAM_DESTROYED` whose self-heal handler
  logged a spurious stderr `Stream error` and deleted the freshly-created replacement stream from
  the map, spilling that component's logs into the fallback for ~1s. The handler is now detached
  before the intentional `destroy()`.
- **Audit log rotates by size instead of growing unbounded**: `audit.log` now honors the same
  `LOG_MAX_FILE_SIZE` / `LOG_MAX_FILES` limits as the general file logger
  (`audit.log` → `audit.log.1` → …).
- **`FileWriter` self-heals after a transient failure instead of going silently dark**: a
  stream error (directory removed, disk briefly full, file descriptor limit, ...) used to
  either recover only for the one special-cased `ENOENT` case, or permanently drop every future
  log line for that component with no further attempt — until the next process restart.
  `write()` now retries creating the stream on the next call when it's missing, throttled to at
  most once per second per component so a persistently broken filesystem isn't hit with a
  `createWriteStream`/`statSync` pair on every single log line. A component's own file is
  restored once the underlying issue clears, rather than commingling its lines into the
  fallback file forever after one blip. A component's failure (init, runtime stream error, or a
  failed recreate) is now also reported on stderr — previously `createStream()`'s own init-time
  failure path was completely silent — once per outage, not once per line.

- **SSE sessions and tool calls now carry the authenticated identity**: the legacy SSE
  transport never threaded a connecting client's verified auth into either of the two places
  that needed it, so a successful login had no effect over SSE — sessions and tool calls were
  indistinguishable from anonymous:
  - `SseRequestHandler.handleConnection()` never read `req.auth` from the initiating
    `GET /sse` request, so `session.auth` was always unset (session logging, audit, and the
    `onClientConnected` lifecycle hook all saw an anonymous session regardless of login).
  - `SseTransport.handlePostMessage()` never passed `req.auth` from each `POST /sse/message`
    through to the SDK's `onmessage` callback, so `extra.authInfo` — and therefore
    `getCurrentToolContext().auth` inside a tool handler — was always `undefined`.

  Both now mirror the patterns the Streamable HTTP stateful handler and the SDK's own
  `StreamableHTTPServerTransport` already use (`createAuthContext(req.auth, ...)` for the
  session, `{ authInfo: req.auth }` for each message), which was unaffected by either gap.

- **Documentation defaults corrected to match the actual schema**: `MCP_TRANSPORT`'s JSDoc said
  "default: http" while the schema (and README) default is `stdio`; `json_response`'s doc said
  "default: true" while the actual default is `false`; the `metrics_exporter` doc and
  `telemetry/sdk.ts`'s module comment said "default: 'otlp,prometheus'" while the real default is
  `'prometheus'`. No behavior changes — only the comments were wrong.

- **Client-supplied `Mcp-Session-Id` truncated before entering the access log**: the API access
  log middleware was the only transport log site that didn't length-bound this client-controlled
  header (up to ~16 KB), unlike every other request field it logs. Now truncated the same way.
- **Invalid `byteSizeSchema`/`durationSchema` env values now raise a proper `ZodError`**: these
  transforms previously threw a bare `Error` from inside `.transform()` on malformed input (e.g.
  `MCP_RATE_LIMIT_WINDOW_MS=abc`), bypassing the `ConfigurationError` taxonomy every other invalid
  config field goes through. Now reported as a Zod issue like the rest of the schema.
- **`iconFromFile()` checks the file size before reading, not after**: the 1 MB cap previously
  only rejected an oversized file post-read, so a mis-pointed path at a very large file would be
  pulled fully into memory first. Now `stat`s the file and rejects oversized files before the read.
- **File-log retention no longer deletes the audit trail or foreign logs**: `FileWriter`'s
  retention sweep previously `unlink`ed *any* `.log` file in `LOG_DIR` past its retention age —
  not scoped to its own components. Since the audit trail (`audit.log`) defaults to the same
  directory, a quiet server could have its audit log silently deleted by the sweep (with the
  audit module's open append fd then writing into the deleted inode). Retention is now scoped to
  each writer's own component files (base + rotated variants) only.
- **Audit sink now actually disables itself on a write error, as documented**: the stream
  `'error'` handler logged a warning but never stopped `getStream()` from handing back the
  errored stream, so every subsequent event silently failed to write instead of becoming a clean
  no-op. Matches the documented "a write failure disables the sink for the rest of the process".
- **`FileWriter` stream map keyed consistently by the sanitized component name**: previously keyed
  by the raw name while the file path used the sanitized one, so two raw names that sanitize to
  the same file (e.g. `a/b` and `a_b`) could open two independent streams appending to one file
  with split byte-accounting (premature or delayed rotation).
- **OAuth client auto-registration no longer trusts query-param casts**: `client_id`/`redirect_uri`
  at `/authorize` were read via `as string` casts, but Express yields an *array* for repeated query
  params (`?client_id=a&client_id=b`), which the casts let through unchecked into
  `getClient()`/`registerClient()`. Now narrowed with `typeof === "string"` (the same pattern the
  authorize handler already used for `?provider=`); non-string values fall through to the SDK's own
  validation.
- **Refresh-token exchange now registers the new access token and fires `onTokenExchanged`**:
  `exchangeRefreshToken()` previously returned the refreshed tokens without updating
  `tokenRegistry` or invoking the exchange hook, so verification only worked via the
  single-provider fallback and consumers relying on `onTokenExchanged` (e.g. to rotate a
  downstream credential) never saw the refresh. Now mirrors the authorization-code exchange path.
- **Browser-login upstream fetches now have a timeout**: `exchangeCode()` and
  `validateGitHubToken()` in the stdio browser-login flow omitted `AbortSignal.timeout(...)`,
  unlike every other upstream OAuth call — a hung token/userinfo endpoint could stall the pending
  login flow indefinitely. Now bounded by the same `OAUTH_FETCH_TIMEOUT_MS`.
- **`/ready` no longer reflects raw readiness-check errors to unauthenticated callers**: a
  consumer-provided `readinessCheck()` throwing (e.g. `Error("connect ECONNREFUSED 10.2.3.4:5432")`)
  had its `message` embedded verbatim in the JSON body of the unauthenticated, unrate-limited
  `/ready` endpoint. The client now sees a generic `"<serviceLabel> readiness check failed"`
  reason; the full detail is logged server-side.
- **Graceful HTTP shutdown drains in-flight requests instead of aborting them**: `shutdown()`
  previously called `closeAllConnections()` before `server.close()`, killing any in-flight POST
  immediately. Now `server.close()` + `closeIdleConnections()` run first, giving active requests a
  bounded 3s grace window to finish before a force-close backstop.
- **CORS now exposes the `Mcp-Session-Id` response header**: without `exposedHeaders`, a
  cross-origin browser MCP client could not read the session ID the SDK returns on `initialize`
  and so could never establish a stateful session.
- **Quality/audit pass**: removed a stale `as unknown as MetricReader` cast in the telemetry SDK
  (the OpenTelemetry version skew it worked around is resolved; `PrometheusExporter` now extends
  `MetricReader`); repaired two OAuth provider tests that broke when the callback flow switched from
  an HTTP 302 to an HTML success-redirect page (they now assert the client code carried by the
  `<meta refresh>` page — restoring real coverage of the code-exchange and PKCE-TTL paths); and
  resolved the full ESLint warning backlog (real fixes where genuine — e.g. `(string & {})` on error
  `code` unions to keep known-code autocomplete — and reasoned, documented suppressions where the
  flag was a false positive on trusted-config regexes or intentional boundary/race defense).
- **`AuthOptions.onAuthenticated` now actually called**: The hook was documented since 1.0.x but
  was never invoked — its return value was silently discarded. It is now wired to the auth
  middleware and called after every successful token verification. The result is merged into
  `req.auth.extra` and flows through to `context.auth.extra` in tool handlers as documented.
- **`McpSession.dispose()` no longer silently swallows `sdk.close()` errors**: if the SDK throws
  before its `onerror` callback fires, the error is now logged as a fallback instead of being lost.
- **Final "stopped" log message no longer dropped on shutdown**: `McpServerInstance.stop()` closed
  log streams before logging `SERVER_STOPPED`, so file-based log targets never saw it. The message
  is now logged before `Logger.closeStreams()` runs.
- **`booleanFromEnv()` accepts more truthy spellings**: now uses `parseEnvBoolean()`
  (`1`/`true`/`yes`/`on`, case-insensitive) instead of a bare `=== "true"` comparison.
- **Circular-import crash on startup (`ReferenceError: Cannot access 'CONFIG_FILE_SECTIONS' before
  initialization`)**: `config/extensions.ts` imported `CONFIG_FILE_SECTIONS` via the `config/file`
  barrel instead of directly from the module that defines it, landing in the same import cycle as
  `config/file/loader.ts` and `config/config-cache.ts`. Depending on which module a given entry point
  happened to touch first, ESM's cycle resolution could return that barrel's namespace before its own
  re-export of `CONFIG_FILE_SECTIONS` had run, crashing at module-evaluation time on a `const` still in
  the temporal dead zone. Fixed by importing directly from `config/file/schema.ts` (the actual leaf
  module — matching the pattern `config/file/loader.ts` already used), which is unaffected by the
  cycle regardless of entry order.
- **Server crashed on startup with `Content-Security-Policy received a duplicate directive
  "form-action"` whenever no custom `MCP_HELMET_CSP` was configured**: the default-CSP branch in
  `createExpressApp()` unconditionally added a `formAction` directive on top of Helmet's own
  `getDefaultDirectives()`, which — depending on the installed Helmet version — may already include
  `form-action`; Helmet treats the kebab-case and camelCase spellings as the same directive and
  throws rather than silently merging them. Now only added when not already present in the defaults.

### Changed

- **Reorganized into self-contained building blocks** (internal; no public API or runtime-behavior
  change beyond the pruning under Removed): `utils/` is now dependency-free; the `utils`↔`errors`
  cycle is broken by moving the MCP icon helper to `mcp/icon` (`iconFromFile` still exported from
  the root); the audit trail moved under `logger/audit` as a level-independent sink and no longer
  reads config itself (the composition root passes the resolved path + `LOG_*` limits). Public
  re-exports (`logAuditEvent`, `iconFromFile`, …) are unchanged.
- **Collapsed duplicated server internals**: the four-layer server-option plumbing now flows through
  shared `ServerIdentity` / `SessionRuntimeOptions` (and `ServerOptions` derives from
  `CreateServerOptions`); the per-registry SDK-binding boilerplate and the two transport handlers'
  session auth/close wiring are de-duplicated into shared helpers. No API or behavior change.
- **Quieter access log**: `apiAccessLog` now logs routine traffic — CORS `OPTIONS` preflights,
  `.well-known/*` discovery probes, and `3xx` responses — at `debug`; substantive calls and
  `4xx`/`5xx` errors stay at `info`.
- **Tidier startup logs**: dropped the redundant `Security:` message prefix (the `[Security]`
  component tag already conveys it) and the duplicate OAuth-issuer log line (kept once, on the
  "OAuth authentication enabled" confirmation).
- **Typed OAuth token-exchange response**: `parseTokenResponse()` now returns a `TokenResponse`
  type that encodes its existing runtime guarantee (`access_token` is a non-empty string),
  removing two `as string` casts in the token-exchange path (`buildOAuthTokens()` and
  `exchangeAuthorizationCode()`). The OAuth debug log now truncates the upstream authorization
  code via the shared `truncateId()` helper instead of an inline `slice(0, 8)`.
- **Auth-endpoint rate-limit parameters named**: the brute-force limiter's capacity/window
  (CWE-307, see Security) are now `AUTH_RATE_LIMIT_MAX`/`AUTH_RATE_LIMIT_WINDOW_MS` constants
  instead of inline magic numbers.
- **Internal `sanitizeForLog()` renamed to `truncateForLog()`** (transport middleware): the old name
  wrongly implied CWE-117 injection sanitization, but the function only trims and length-bounds
  untrusted input (now via a named `MAX_LOG_INPUT_LENGTH` constant instead of an inline `200`) — the
  actual control-character escaping is applied separately by the Logger pipeline's `InjectionGuard`.
  Renamed for honesty and to disambiguate it from the scrubber's `sanitizeForLogging()`. Internal
  helper (not part of the public package surface); no consumer impact.
- **`mapUserInfo` and `onTokenExchanged` are now ctx-first**: Signature changed from `(token, data) => …`
  to `(ctx: ProviderContext, token, data) => …`. The compiler catches every call site that needs updating.
- **`serverUrl` replaces `serverCallbackUrl`**: The option key in `CreateOAuthProviderOptions` is now
  `serverUrl` (the server base URL; `/callback` is appended internally). The old name is removed.
- **`UpstreamEndpoints` moved to main package**: Previously only accessible as an internal type of
  `upstream-provider.ts`; now a first-class export usable independently of the provider factory.
- **OIDC discovery utilities promoted to first-class exports**: `fetchOidcDiscovery()`,
  `getOidcDiscovery()`, `clearOidcDiscoveryCache()` were previously only reachable as a side-effect of
  `createOidcProvider`. They are now exported from the main package and usable independently.
- **OIDC UserInfo claims validated via Zod**: the default `google`/`oidc` userinfo mapper now runs the
  provider's response through a Zod schema instead of ad-hoc `typeof` casts. A response with a missing
  or wrong-typed `sub`, or a wrong-typed optional claim, now fails with a clear validation error
  instead of silently coercing to `undefined`.
- **`[logging].dir` renamed to `[logging].log_dir`** in the config file (the `LOG_DIR` env var is
  unchanged). Consistent with the key now doubling as the default base directory for the audit trail
  (see `resolveAuditFilePath()` above) — existing config files using `dir` need updating.

### Removed

- **Pruned unused public exports** (each was exported but consumed by nobody): config
  `getConfigSource`; errors `redactIfSensitive`, `getHttpStatusForErrorCode`,
  `isValidJsonRpcErrorCode`, `ErrorCategory`; telemetry `getActiveSpan`, `addSpanAttributes`,
  `addSpanEvent`, `getTraceContext`, `FrameworkSpanStatusCode`; and the unused top-level
  `mcp/index.ts` barrel. `BaseRegistry` and `resetAllRegistries` are demoted to internal.
- **`createUpstreamOAuthProvider`** and its types (`UpstreamOAuthOptions`, `UpstreamOAuthProviderResult`)
  — replaced by `createOAuthProvider({ type: "oauth2", ... })`. Clean break; no compatibility aliases.
- **`createOidcProvider`** and its type (`OidcProviderOptions`) — replaced by
  `createOAuthProvider({ type: "oidc", ... })`. Clean break; no compatibility aliases.
- **`createBearerAuth`** and `BearerAuthOptions` — replaced by
  `createAuthMiddleware({ tokenSource: "bearer", ... })`. Clean break; no compatibility aliases.
- **`createCustomHeaderAuth`** and `CustomHeaderAuthOptions` — replaced by
  `createAuthMiddleware({ tokenSource: { header: "..." }, ... })`. Clean break; no compatibility
  aliases.
- **Test-only reset hooks removed from the public API**: `resetConfigCache`, `resetConfigExtensions`,
  `resetStartupWarnings`, `resetDynamicResourceRegistry`, `resetAllRegistries`. These existed only to
  support test isolation and were never meant for application code.
- **`LogEntryBuilder` / `createLogEntry` removed**: the deprecated fluent log-entry builder
  (superseded by `buildLogEntry()`) had no remaining callers.
- **Narrowed top-level package exports**: several internal/advanced symbols are no longer re-exported
  from the main package entrypoint — `isFullOAuthProvider`, `ServerState`,
  `TaskToolRegistry`/`globalTaskToolRegistry`, `parseDuration`/`formatDuration`, and most of the config
  barrel (`getConfigSource`, `CONFIG_FILE_ENV_VAR`, `DISCOVERY_FILENAMES`, `frameworkEnvSchema`,
  `validateConfigConstraints`, `commaSeparatedList`, `optionalCommaSeparatedList`,
  `ConfigSource`, `ConfigFileFormat`). Most remain reachable via their internal module paths — this
  only narrows what the top-level package surface promises to keep stable.
  `authInfoExpiry` and `booleanFromEnv` were listed here in an earlier draft but were never actually
  removed — both are still exported from the package root.
- **`DynamicResource*` type exports narrowed**: only `DynamicResourceEntry` remains at the top level;
  `DynamicResourceRegistryOptions`, `RegisterDynamicResourceOptions`, `RegisterDynamicResourceResult`,
  `ReadDynamicResourceResult`, `DefineDynamicResourceTemplateOptions` are no longer re-exported from
  the main package.
- **`tools.log` / `transport.log` file-log slots**: `DEFAULT_LOG_COMPONENTS` no longer includes
  `"tools"`/`"transport"` — nothing in the framework or a consuming server ever logged under those
  exact component names, so the two files were created eagerly on every startup but stayed
  permanently empty. Tool-call visibility already lives in the audit trail (`logAuditEvent`). File
  logging now creates only `server.log` and `api.log` by default.

### Security

- **CWE-117 injection guard now covers Unicode line-break forging, not just `\n`**: the control-
  character pattern escaped C0 controls and DEL but missed the C1 range (U+0080–U+009F, including
  NEL U+0085) and the Unicode line/paragraph separators U+2028/U+2029 — none of these are `\n`, but
  many terminals, editors, and log viewers render them as a line break, allowing a forged log entry
  to slip past scrubbing that only checked for `\n`/`\r`. All are now escaped.
- **Open-redirect in local-login guarded**: `POST /authorize/local` accepted any `authorize_url`
  starting with `/` as "same-origin" before re-rendering the selection page — but protocol-relative
  (`//evil.com`) and backslash (`/\evil.com`) forms also start with `/` and resolve to a foreign
  origin in a browser, which was then reflected unescaped into the page's provider-button `href`s
  (an open redirect from an otherwise-trusted login page). Now rejected explicitly, falling back to
  `/authorize`.
- **OIDC discovery endpoints re-validated against the SSRF allowlist**: `fetchOidcDiscovery()`
  validated only the `.well-known` discovery URL itself; the `token_endpoint`/`userinfo_endpoint`/
  `revocation_endpoint`/`jwks_uri` values *inside* the returned document were trusted implicitly,
  even though the framework later POSTs the OAuth `client_secret` and user bearer tokens to them.
  A compromised or MITM'd provider could point these at an internal address (e.g. cloud metadata).
  Every discovered endpoint now passes through the same host-allowlist check as the discovery URL.
- **Empty PKCE challenge rejected in local-login**: a `POST /authorize/local` omitting
  `code_challenge` previously stored an empty string and relied entirely on the SDK's `/token`
  handler to enforce PKCE. Now rejected with 400 at the point the code is minted.
- **Upstream authorization code no longer logged, even truncated**: the debug-level token-exchange
  log previously included the first 8 characters of the upstream `code` — inconsistent with the
  module's otherwise strict no-code-logging discipline. Now logs only the provider name.
- **`req.query` array-injection guard**: Query parameters in the OAuth authorize handler (`provider`,
  `code`, `state`, `error`, `error_description`) are now validated with `typeof value === "string"`
  before use. Express coerces repeated keys to arrays (`?provider=a&provider=b`); the previous casts
  silently coerced `string[]` to `"[object Array]"`.
- **PKCE authorization-code TTL**: `challengeForAuthorizationCode` now throws `InvalidGrantError` when
  the stored PKCE context is older than `codeContextTtlMs`, preventing indefinite replay of stale codes.
- **Provider name removed from 400 responses**: Unknown `?provider=` values are no longer reflected back
  to the client (information disclosure); the value is logged server-side at `warn` level only.
- **Discovery document element-type validation**: `scopes_supported` and
  `token_endpoint_auth_methods_supported` fields from OIDC discovery documents are filtered to `string[]`
  before use, preventing non-string elements from propagating into provider configuration.
- **`form-action 'self'` in the default CSP**: prevents login-CSRF (an attacker page submitting
  credentials cross-origin to `/authorize/local`). A custom `MCP_HELMET_CSP` without `form-action`
  now logs a warning explaining the gap instead of silently omitting it.
- **HSTS defaults on when the framework terminates TLS**: `MCP_HELMET_HSTS` is now tri-state
  (unset / `true` / `false`) instead of a plain boolean defaulting to `false`. When unset, HSTS is
  enabled automatically for `transport.mode: "https"` and left off for plain HTTP or HTTPS
  terminated by a reverse proxy — previously it required an explicit `MCP_HELMET_HSTS=true` even
  when the framework itself served TLS. The warning now fires whenever TLS is terminated here but
  HSTS is off (regardless of `NODE_ENV`), replacing the old production-only check.
- **DNS-rebinding protection now also validates `Origin`**: previously only the `Host` header was
  checked (MCP spec MUST); `Origin` validation is added as the spec-recommended second layer — a
  request whose `Origin` host doesn't match the same allowlist is rejected with 403, same as a bad
  `Host`. Requests without an `Origin` header (non-browser MCP clients) are unaffected.
- **Bounded `redirect_uris` per auto-registered OAuth client**: capped at 20 (CWE-770); further
  updates are rejected with a warning instead of growing the array unboundedly.
- **Dedicated rate limiter on auth endpoints**: `/authorize`, `/token`, `/register`, `/callback`, and
  `/authorize/local` now sit behind their own low-capacity limiter (30 req / 15 min) and DNS-rebinding
  protection, separate from the MCP transport limiter — mitigates auth brute-force (CWE-307).
- **Event stores are now session-scoped — cross-session replay closed**: The SDK's `EventStore`
  contract carries no session context, so with one shared store two gaps existed: (1) the SDK stores
  standalone-GET-stream events under the hardcoded constant `_GET_stream` for *every* session, so all
  sessions' GET-stream events interleaved in one record and a client resuming its own stream could
  replay other sessions' events; (2) a client that learned an event ID from another session's stream
  could replay that stream's messages. The stateful handler now wraps the supplied store in a
  per-session namespacing decorator — replay of any stream outside the session's own scope fails
  closed. On session close, the session's stored events are evicted from the inner store immediately
  (data minimization; the TTL sweep remains the backstop). Applies transparently to **any**
  `EventStore` implementation (in-memory, Redis, ...); no changes needed in consumer code or custom
  stores.

## [1.1.2]

### Changed
- tightened the npm publish workflow, including a production TypeScript build config (`tsconfig.prod.json`) in the publish path
- added a hardened repo-level `.npmrc` with documented defaults for stricter, reproducible installs

## [1.1.1]

### Changed
- updated OTEL dependencies to `0.219.0` to pick up bug fixes and improvements in the OTEL SDKs

## [1.1.0]

### Added

- **`resourceLink()` response helper**: New helper that emits a single `resource_link` content block referencing a server-exposed resource by URI. Use when the link is the entire response — for inline use, prefer the new `links` option below.
- **`links` option on response helpers**: `ResponseOptions` gains an optional `links?: readonly ResourceLinkSpec[]` field. `text()`, `json()`, `structured()`, `error()`, `image()`, `audio()` and `multi()` append one `resource_link` block per entry after the primary content. Lets tools point at large or out-of-band payloads (logs, inspect dumps, compose files) without inlining them — clients call `resources/read` with the URI to retrieve the full content.
- **`ResourceLinkSpec` type**: Exported type for resource link entries (`uri`, `name`, optional `mimeType` / `description` / `title` / `annotations`).
- **`DynamicResourceRegistry`**: In-memory store for ephemeral, session-bound resources. Tools register large per-call payloads at runtime and return only the generated `ephemeral://<category>/<id>` URI to the client. Strict session-binding: `read()` requires the caller's `sessionId` to match the registering session — cross-session reads throw a 403. Per-entry TTL with periodic cleanup, FIFO eviction at `maxEntries`, 32-hex-char ids from `crypto.randomBytes(16)`. Entries owned by a session are released automatically when that session disconnects. Exposed via `getDynamicResourceRegistry()`, `configureDynamicResourceRegistry()` and `resetDynamicResourceRegistry()`.
- **`defineDynamicResourceTemplate()`**: Convenience factory that registers the single resource template (`{scheme}://{category}/{id}`) used to serve all entries from the dynamic registry. Bound to the singleton by default; an explicit `registry` option allows isolated registries (multi-tenant, testing).
- **`ResourceContext` on resource read handlers**: `defineResource()` and `defineResourceTemplate()` pass an optional `ctx?: ResourceContext` argument with `sessionId` and `authInfo`. Existing handlers that ignore the argument keep compiling. This is the mechanism that powers session-bound dynamic resources.
- **`ResourceReadResult` return shape**: `read()` handlers may now return `{ content, mimeType? }` to override the static `mimeType` per call — required when one template serves entries with mixed MIME types.
- **`structured()` response helper**: New helper for tools that declare an `output` schema. Sets `structuredContent` as the primary payload and emits a `TextContent` block alongside it — matching the MCP 2025-06-18 "Structured Content" recommendation that servers SHOULD also return a serialized representation in a `TextContent` block for clients that do not yet read `outputSchema`. By default the helper serializes the payload as pretty-printed JSON; callers may pass `options.text` to provide a custom human-readable rendering (Markdown, ASCII table, etc.) for client UIs while keeping `structuredContent` as the single source of truth for the LLM. Use `text()` for tools without an output schema (state-change confirmations, free-form messages).
- **`StructuredResponseOptions` type**: New options shape exposed alongside the helper. Extends `ResponseOptions` with `text?: string` (custom `TextContent` override) and `indent?: number` (JSON indentation when no `text` is provided, default 2).
- **`output` schema on `defineTool()`**: `ToolDefinition` now accepts an optional `output: ZodTypeAny` field. The framework forwards it to the MCP SDK as `outputSchema`, so it appears in `tools/list` responses and the SDK validates the handler's `structuredContent` against it on every call. Enables typed structured tool results per MCP 2025-06-18 spec without bypassing `defineTool()`.
- **`structuredContent` on response helpers**: `ResponseOptions` exposes an optional `structuredContent` field that `text()`, `json()`, `error()`, `image()`, `audio()` and `multi()` forward onto the resulting `CallToolResult`. Tool handlers can now return both a human-readable `content` array and a typed payload that mirrors the tool's `output` schema in a single call.

### Changed

- **`createSessionManager()` always wraps `onClientDisconnected`**: The session-lifecycle hook is now installed unconditionally so the framework can release dynamic resources tied to a session, regardless of whether the consumer registered a hook. User-supplied hooks still run after the framework cleanup. No behavioral change for consumers that do not use dynamic resources.

## [1.0.6]

### Changed

- **Docs deployment switched to GitHub Actions Pages**: `docs.yml` no longer pushes to a `gh-pages` branch via `peaceiris/actions-gh-pages`. It now uses the official `actions/upload-pages-artifact` + `actions/deploy-pages` flow with two jobs (`build`, `deploy`). Eliminates the Jekyll build error from the GitHub Pages "Deploy from branch" source and removes the deprecated Node.js 20 actions warning.

- **Dependency updates**: Bumped all direct and transitive dependencies to their latest versions.
  - `@opentelemetry/resources`, `@opentelemetry/sdk-metrics`, `@opentelemetry/sdk-trace-base`: `2.6.1` → `2.7.1`
  - `@types/node`: `25.5.0` → `25.6.0`
  - `@typescript-eslint/*`: `8.58.0` → `8.59.2`
  - `dotenv`: `17.3.1` → `17.4.2`
  - `eslint`: `10.1.0` → `10.3.0`
  - `express-rate-limit`: `8.3.2` → `8.5.0`
  - `prettier`: `3.8.1` → `3.8.3`
  - `typedoc`: `0.28.18` → `0.28.19`
  - `typescript-eslint`: `8.58.0` → `8.59.2`
  - `vitest`: `4.1.2` → `4.1.5`
  - `yaml`: `2.8.3` → `2.8.4`

### Security

- **Token permissions hardened across all workflows** (Scorecard #16): Top-level `permissions` in all GitHub Actions workflows are now set to `contents: read` (read-only). Write permissions are scoped to the specific job that requires them. Affected workflows: `docs.yml` (`contents: write` moved to `deploy-docs` job), `publish-npm.yml` (`id-token: write` moved to `publish-npm` job).
- **Eliminated `actions: write` permission in release workflow**: The `publish` job in `release.yml` previously used `gh workflow run` to trigger `publish-npm.yml`, which required `actions: write`. Replaced with a reusable workflow call (`workflow_call`) — `publish-npm.yml` now exposes a `workflow_call` trigger, so `release.yml` invokes it directly without any elevated permissions.

## [1.0.5]

### Fixed

- **Graceful handling of missing `MCP_CONFIG_FILE_PATH`**: If `MCP_CONFIG_FILE_PATH` points to a file that doesn't exist (e.g. Docker volume not mounted, wrong path in env), the server no longer crashes with `ConfigurationError`. Instead a startup warning is buffered and the server continues using environment variables only. An unsupported file extension remains a hard error (typo in env var).

 - Improvements, and security hardening

## [1.0.4] - fix: SSE keepalive, log notification wiring, session logging, security improvements

### Added

- **SSE stream keepalive**: Idle SSE streams (GET `/mcp`, GET `/sse`) are now kept alive with periodic SSE comment lines (`:keepalive`) every 30 seconds. Prevents TCP/proxy idle timeouts from terminating long-lived server-to-client notification streams. Affects both Streamable HTTP (stateful) and legacy SSE transports. Per WHATWG SSE Spec Section 9.2.7.
- **MCP log notification wiring**: Framework logger calls during tool execution are now forwarded as `notifications/message` to the connected MCP client. Uses AsyncLocalStorage context injection so any `logger.*()` call inside a tool handler automatically reaches the client — no manual notification code needed.
- **`sendNotification` on `ToolContext`**: Tool handlers can now send arbitrary MCP server notifications (e.g. `notifications/resources/updated`) via `context.sendNotification()`. Re-exports `ServerNotification` type from the SDK.
- **Per-session `logging/setLevel`**: Each MCP client session independently controls its own log notification verbosity via the `logging/setLevel` request. Previously, `setLevel` was global across all sessions.
- **Progress reporter logging**: `createProgressReporter()` now logs trace/debug messages for rate-limiting, successful sends, and failures — aids debugging without flooding MCP clients.

### Changed

- **`MCP_JSON_RESPONSE` default changed to `false`**: SSE streaming is now the default for all responses. JSON mode silently drops in-flight notifications (progress, logging) because the SDK response stream has no SSE controller — only the final tool result reaches the client. Updated JSDoc with explicit warning.

### Fixed

- **Trace-level MCP notification spam**: `logger.trace()` calls (e.g. progress rate-limiting diagnostics) were being forwarded as MCP `debug` notifications because `trace` mapped to `"debug"` in `LOG_LEVEL_TO_MCP`. Now filtered at both `createContextLogger()` and `forwardToMcpBridge()` entry points — trace stays local.

### Security

- **CWE-770: Rate limiter before auth** (CodeQL #1): Moved rate limiter middleware before authentication middleware in Express pipeline. Previous order allowed unauthenticated clients to bypass rate limiting and brute-force auth endpoints. New order: DNS Rebinding → Rate Limiter → Auth → Protocol Version.
- **CWE-693: Remove `frameguard: false` option** (CodeQL #2): Removed the ability to disable X-Frame-Options entirely via `MCP_HELMET_FRAME_OPTIONS=false`. Disabling clickjacking protection is a security misconfiguration. Only `DENY` and `SAMEORIGIN` are now allowed. For granular framing control, use CSP `frame-ancestors` via `MCP_HELMET_CSP`.
- **CWE-1333: ReDoS in URL trailing-slash removal** (CodeQL #3/#4/#5): Replaced polynomial-time regex `/\/+$/` with linear `stripTrailingSlashes()` utility using `charCodeAt` loop. Fixed in `oidc-discovery.ts` (3 occurrences), `upstream-provider.ts` (1), and `telemetry/sdk.ts` (1).
- **`eslint-plugin-security` integration**: Added Node.js security linting rules (OWASP patterns: eval injection, child_process, unsafe regex, non-literal require, object injection). Custom overrides for framework-specific patterns (File-Writer, ESM-only).
- **Pinned npm version in publish workflow** (Scorecard #7): Changed `npm install -g npm@latest` to `npm@11.12.1` in `publish-npm.yml` for reproducible builds and supply-chain integrity.

## [1.0.3] - BREAKING: Remove connection module, add ReadinessConfig

### Added

- **OTEL Console-Exporter Stdio Guard**: When transport mode is `stdio`, OTEL console exporters (`ConsoleSpanExporter`, `ConsoleMetricExporter`) are automatically overridden to `"none"` with a warning. Console exporters write to stdout, which would corrupt the MCP JSON-RPC protocol. Defense-in-depth measure — users should use `"otlp"` exporter with a collector instead.

### Removed

- **BREAKING**: Removed entire `connection/` module (`ConnectionStateManager`, `ServiceClient`, `ServiceClientFactory`, `HealthCheckResult`, `HealthStatus`, `isServiceClient`)
  - Connection/API management is consumer-specific, not framework responsibility
  - Removed subpath export `mcp-server-framework/connection`
  - Removed `ConnectionError` from error categories and `FrameworkErrorFactory.connection.*`
  - Removed `createConnectionTelemetry()` from telemetry module
  - Removed `ErrorCodes.CONNECTION_ERROR` and `ErrorCategory.CONNECTION`

### Changed

- **BREAKING**: `HealthConfig<TService>` replaced with `ReadinessConfig`
  - Old: `health: { connectionManager, isApiConfigured, apiLabel }`
  - New: `health: { readinessCheck: () => boolean | string, serviceLabel }`
  - `/ready` endpoint no longer reports API connection state
  - `/ready` now calls the generic `readinessCheck()` callback
  - `/ready` handler is now `async` to support async readiness checks

### Fixed

- **Stdio stdout corruption** (critical): Fixed multiple interacting issues that caused `[INFO]` log lines to appear on stdout when using stdio transport, breaking MCP JSON-RPC protocol for clients like Claude Desktop:
  - **Logger default transport**: Changed default `MCP_TRANSPORT` in logger bootstrap from `"http"` to `"stdio"` — the safe default that routes all logs to stderr. Previously, the logger assumed HTTP mode before config was applied, causing early log lines to write to stdout.
  - **Startup log ordering**: Reordered `McpServerInstance.start()` so that `applyProgrammaticOverrides()`, `applyLoggerConfig()`, `setConfigLogger()`, and `flushStartupWarnings()` all execute **before** the first `logger.info(SERVER_STARTING)` call.
  - **Transport mode bridge**: Added `MCP_TRANSPORT` override in `mapServerOptionsToOverrides()` so that programmatic `transport.mode` from `createServer()` / `McpServerBuilder` is correctly propagated to the config system.
  - **Constructor hygiene**: Removed pre-config `logger.debug()` call from `McpServerInstance` constructor that could fire before logger configuration was applied.
- **Logger NODE_ENV type assertion**: Fixed ESLint `no-unnecessary-condition` by reordering the nullish coalescing and type cast — `(process.env.NODE_ENV ?? "development") as ...` instead of casting before `??`

### Migration Guide

Replace `HealthConfig` with `ReadinessConfig`:
```typescript
// Before (v1.x)
import { ConnectionStateManager, type ServiceClient } from 'mcp-server-framework/connection';

health: {
  connectionManager: myManager,
  isApiConfigured: () => !!process.env.API_URL,
  apiLabel: 'my-api',
}

// After (v1.0.3)
health: {
  readinessCheck: () => myManager.isConnected() || 'API not connected',
  serviceLabel: 'my-api',
}
```

Connection management should now be handled locally in consumer code:
```typescript
// Simple local connection tracking (replaces ~565 LOC ConnectionStateManager)
let client: MyApiClient | null = null;
let connected = false;

export function isConnected(): boolean { return connected; }
export function getClient(): MyApiClient | null { return client; }
```

## [1.0.2] - fix: license format, logging improvements, session-not-found response

### Fixed

- **License** updated license files to .txt format for further compatibility and fixed GitHub license auto detection
- **Tool error logging**: Expected tool errors (`statusCode < 500`, e.g. invalid input, not found, auth failures) now logged at WARN with message-only instead of full error object with stack trace. Real errors (`>= 500`) retain full stack trace at ERROR level
- **Session-not-found response**: HTTP 404 responses for expired/unknown sessions now send plain text instead of JSON-RPC body. The MCP SDK reads non-2xx response bodies as raw text, so the previous JSON-RPC envelope appeared as an ugly nested string in client error messages. Affects Streamable HTTP (POST, GET, DELETE) and SSE legacy transport

---

## [1.0.1] - fix: session lifecycle, logging, config & OTEL improvements 

### Added

- `parseDuration()` utility for parsing human-readable durations (`"15m"`, `"1.5h"`, `"500ms"`, `"2d"`, `"1w"`) into milliseconds — analogous to `parseByteSize()`
- `formatDuration()` utility for converting milliseconds to human-readable durations (`"15m"`, `"1h 30m"`, `"2d"`) — inverse of `parseDuration()`
- `durationSchema()` Zod helper for duration environment variables with human-readable defaults — analogous to `byteSizeSchema()`
- `DURATION_REGEX` pattern for validating duration strings in config file schemas
- Export `interpolate()` and `MessageParams` type from the main barrel (`mcp-server-framework`) for consumer use
- `ignoreOutgoingRequestHook` on `HttpInstrumentation` to prevent recursive instrumentation of outgoing OTLP export HTTP calls — eliminates ECONNREFUSED feedback loop when no collector is running

### Changed

- **BREAKING**: Rename `MCP_CONFIG_FILE` environment variable to `MCP_CONFIG_FILE_PATH` for clarity
- **TextFormatter defaults**: `includeTimestamp` and `includeComponent` now default to `false`, matching the framework's env schema defaults (`LOG_TIMESTAMP=false`, `LOG_COMPONENT=false`). Previously the TextFormatter itself defaulted to `true`, causing timestamps and component tags to appear in early startup logs before `applyLoggerConfig()` runs
- **OTEL DiagLogLevel default**: Changed from `INFO` to `WARN` to reduce baseline OTEL SDK diagnostic noise. Users can opt in to verbose output via `OTEL_LOG_LEVEL=DEBUG`
- **Optional transport config**: `CreateServerOptions.transport` and `ServerOptions.transport` are now optional — when omitted, transport mode is resolved from the config cascade (`MCP_TRANSPORT`, `MCP_TLS_CERT_PATH`, `MCP_TLS_KEY_PATH`). Host and port continue to flow through `MCP_BIND_HOST` and `MCP_PORT`
- **OTEL init message**: Now shows active exporter types (`traces`, `metrics`); OTLP endpoint is only displayed when an OTLP exporter is actually configured. Removed duplicate `Starting transport` and redundant `OpenTelemetry initialized` DEBUG log lines. `Server started` promoted from DEBUG to INFO
- Config file field `security.rate_limit_window_ms` renamed to `security.rate_limit_window` — now accepts both numeric milliseconds and human-readable durations (e.g. `"15m"`)
- Config file field `telemetry.metric_export_interval` now accepts both numeric milliseconds and human-readable durations (e.g. `"60s"`)
- `MCP_RATE_LIMIT_WINDOW_MS` env var now accepts human-readable durations (e.g. `"15m"`) in addition to plain millisecond counts
- `OTEL_METRIC_EXPORT_INTERVAL` env var now accepts human-readable durations (e.g. `"60s"`) in addition to plain millisecond counts

### Fixed

- **OTEL metrics default**: `OTEL_METRICS_EXPORTER` default changed to `"prometheus"` only, removing `"otlp"` — reduces instrumentation overhead when no OTLP collector is configured
- **Session limits**: Per-transport limits (`MCP_MAX_STREAMABLE_HTTP_SESSIONS`, `MCP_MAX_SSE_SESSIONS`) are now independent caps within the global `MCP_MAX_SESSIONS` pool (first-come-first-served). Previously the constraint checked `HTTP + SSE <= MAX` (additive), which artificially restricted valid configurations.
- **Session limits**: `MCP_MAX_STREAMABLE_HTTP_SESSIONS` default changed from `100` to `200` to match the global default — no artificial restriction out of the box
- **Session limits**: `hasCapacityForTransport()` now checks the global limit first before per-transport caps, preventing edge cases where the store rejects silently
- **Health endpoint**: `/health` now returns minimal liveness data (`status`, `version`, `uptime`) only — session counts moved to `/ready` where they belong for orchestration probes
- **Session logging**: `InMemorySessionStore` logs (create, close, shutdown) demoted from INFO to TRACE — the store is an internal data layer. `SessionManagerImpl` logs (create, closeAll, dispose) promoted from DEBUG to INFO — the manager is the authoritative public facade. Eliminates confusing duplicate log lines at default log levels. Redundant shutdown logs removed from `removeAll()` — the manager's `closeAll()` already covers the shutdown sequence.
- **Session logging**: Removed redundant TRACE and WARN logs from `McpSession.dispose()` — `sdk.close()` triggers `onclose`/`onerror` callbacks which are the canonical logging source. SSE transport handler `closeOnce` demoted from DEBUG to TRACE to match Streamable HTTP handler pattern.
- **Shutdown log ordering**: `closeAll()` now logs "Closing all sessions..." BEFORE removing sessions from the store, fixing inverted log sequence where store TRACE appeared before manager INFO announcement
- **ESLint**: Removed unnecessary `if (req.query)` guard in `StatefulHandler.resolveSessionId()` — Express `req.query` is always truthy

---

## [1.0.0] - Framework Release

Initial public release. Extracted and generalized from [Komodo MCP Server](https://github.com/MP-Tool/komodo-mcp-server) v1.2.2 into a standalone, client-agnostic framework for building production-ready Model Context Protocol servers.

### Added

#### Server Creation

- `createServer()` high-level API for zero-boilerplate server setup with auto-registry integration
- `McpServerBuilder` fluent builder API for advanced server wiring with full control over providers, lifecycle hooks, and transport configuration
- `ServerInstance` abstraction with `start()`, `stop()`, and state inspection

#### MCP Primitive Factories

- `defineTool()` — type-safe tool definitions with Zod schema validation and auto-registration in the global registry
- `defineResource()` — static URI-based resource definitions with auto-registration
- `defineResourceTemplate()` — dynamic resource templates using RFC 6570 URI templates
- `definePrompt()` — prompt template definitions with typed argument schemas
- `defineApp()` — combined tool + UI resource declarations for rich client interfaces via `_meta.ui.resourceUri`
- `defineTask()` *(experimental)* — async background task definitions with `tasks/list`, `tasks/get`, `tasks/cancel` protocol support

#### Registry System

- `ToolRegistry`, `ResourceRegistry`, `PromptRegistry`, `TaskToolRegistry` classes implementing MCP SDK Provider interfaces directly (no adapter overhead)
- Global registry singletons (`globalToolRegistry`, `globalResourceRegistry`, `globalPromptRegistry`, `globalTaskToolRegistry`) for auto-registration
- `resetAllRegistries()` utility for test isolation
- `BaseRegistry<T>` abstract class with shared registration, lookup, and listing logic
- Scope-based access enforcement via `requireAuth()`, `requireScope()`, `requireScopes()`, `hasScope()`, `hasAllScopes()`, `hasAnyScope()`

#### Response Helpers

- `text()`, `json()`, `error()`, `image()`, `audio()`, `multi()` — ergonomic content constructors replacing manual content array assembly
- Content annotation support (`audience`, `priority`, `lastModified`) on all response helpers

#### Transport Layer

- **Multi-transport architecture** — Stdio, Streamable HTTP (stateful and stateless), SSE (legacy) — same `defineTool()` code works across all modes
- Native HTTPS/TLS support with configurable certificate paths, passphrase, and trust-proxy settings for reverse proxies
- Stateless session mode for serverless and edge deployments with zero state overhead
- SSE stream resumability via pluggable `EventStore` interface
- Express 5.x-based HTTP stack with automatic route mounting for `/sse`, `/message`, and `/mcp` endpoints
- `StdioTransport` wrapper for stdio-mode servers

#### Authentication & Security

- **OAuth 2.1 / OIDC support** with three provider patterns:
  - `createOidcProvider()` — auto-discovery for Keycloak, Auth0, Okta, Azure AD
  - `createUpstreamOAuthProvider()` — upstream OAuth proxy (GitHub, Google, custom)
  - Custom `TokenVerifier` callback for manual token validation
- `fetchOidcDiscovery()` / `getOidcDiscovery()` with in-memory caching and TTL
- `createBearerAuth()` and `createCustomHeaderAuth()` middleware factories
- Security middleware stack enabled by default for HTTP transports:
  - Helmet security headers
  - DNS rebinding protection
  - Configurable rate limiting (`express-rate-limit`)
  - MCP protocol version validation
  - Request logging middleware

#### Session Management

- `SessionManagerImpl` with configurable idle timeouts, heartbeat keep-alive, and dead connection cleanup
- `SessionStore` interface with `InMemorySessionStore` default — pluggable for Redis, PostgreSQL, or any backend
- `SessionHousekeeper` for periodic session cleanup and capacity enforcement
- `SessionFactory` for transport-aware session creation
- Max session capacity with configurable limits

#### Connection Management

- Generic `ConnectionStateManager<TClient>` for API client lifecycle with health checks, state transitions, and reconnection tracking
- `ServiceClient` / `ServiceClientFactory` interfaces — `healthCheck()` is optional
- `isServiceClient()` type guard

#### Configuration

- Five-level config cascade: defaults → `.env` file → config file (TOML / YAML / JSON) → environment variables → programmatic overrides
- Config file auto-discovery (`mcp-server.toml`, `mcp-server.yaml`, `mcp-server.json`) or explicit path via `MCP_CONFIG_FILE`
- `getFrameworkConfig()` for reading resolved configuration at runtime
- `registerConfigSection()` for consumer-defined config extensions
- `getAppConfig()` for reading custom application configuration sections
- `ConfigCache` with startup validation and constraint checking
- Startup warning system for misconfiguration detection
- Env helpers: `booleanFromEnv()`, `commaSeparatedList()`, `optionalCommaSeparatedList()`, `parseEnvBoolean()`, `getEnvString()`, `getEnvOptional()`

#### Logging

- Pipeline-based `Logger` with JSON (ECS-compatible) and text formatters
- File and console writers with `CompositeWriter` for simultaneous output
- `AsyncLocalStorage`-based request context propagation
- Secret scrubbing: JWT, Bearer tokens, and API keys automatically redacted from log output
- CWE-117 log injection guard — strips ANSI escape sequences and neutralizes injection attempts
- `McpLogger` for SDK-level logging notifications to connected MCP clients
- `configureLogger()` / `getLoggerConfig()` for runtime log configuration
- Trace context integration for OpenTelemetry correlation

#### Observability

- OpenTelemetry integration with zero-cost lazy loading (no overhead when disabled)
- Distributed tracing: `getTracer()`, `withSpan()`, `withSpanSync()` helpers
- Metrics collection with `MCP_ATTRIBUTES` semantic conventions
- OTLP and Prometheus export support
- `ConnectionTelemetryBridge` for connection state metric reporting
- `DiagLogger` adapter for OpenTelemetry diagnostics
- `initializeTelemetry()` / `shutdownTelemetry()` lifecycle management

#### Error System

- `AppError` base class with structured error hierarchy:
  - `McpProtocolError` — MCP protocol violations
  - `SessionError` — session lifecycle failures
  - `TransportError` — transport-layer issues
  - `ValidationError` — input validation failures with typed `ValidationIssue` details
  - `ConfigurationError` — configuration errors
  - `OperationError` / `OperationCancelledError` — business logic failures
  - `ConnectionError` — API connectivity issues
  - `AuthenticationError` / `AuthorizationError` — auth failures
  - `InternalError` — unexpected system errors
  - `RegistryError` — registry operation failures
- `FrameworkErrorFactory` — single-import factory with unique error IDs, HTTP/JSON-RPC code mappings, recovery hints, and cause chains
- Full error serialization via `SerializedError` for structured logging and API responses

#### Health & Readiness

- `/health` liveness endpoint (Kubernetes-compatible)
- `/ready` readiness endpoint with aggregated checks: API connectivity, session capacity, configuration validation
- `/metrics` endpoint for Prometheus scraping (when OpenTelemetry is enabled)
- Configurable health check handlers for custom scenarios

#### Lifecycle & Shutdown

- `ServerLifecycleHooks` — `onBeforeStart`, `onAfterStart`, `onBeforeStop`, `onAfterStop` hooks
- Graceful shutdown with SIGINT/SIGTERM handling, session draining, and configurable timeouts
- MCP protocol handlers: ping and progress reporting

#### Utilities

- `z` (Zod) re-export for single-import schema definitions
- String helpers, validation utilities, and Zod helper functions
- Sensitive key detection for log scrubbing

#### Developer Tooling

- TypeDoc configuration for API documentation generation
- ESLint + Prettier configuration
- Vitest test setup
- EditorConfig for consistent code style
- Renovate configuration for automated dependency updates
- GitHub Actions workflows: npm publishing, GitHub Releases with attestation, documentation deployment, OpenSSF Scorecard

#### Subpath Imports

- `mcp-server-framework/config` — configuration access
- `mcp-server-framework/connection` — connection state management
- `mcp-server-framework/errors` — error classes and factory
- `mcp-server-framework/http` — Express app and HTTP server utilities
- `mcp-server-framework/logger` — logging infrastructure
- `mcp-server-framework/session` — session management
- `mcp-server-framework/telemetry` — OpenTelemetry integration

### Infrastructure

- Licensed under LGPL-3.0 (GNU Lesser General Public License v3.0 or later)
- Node.js ≥ 20.0.0 required
- TypeScript 5.x with ESM-only output
- Express 5.x for HTTP transport
- MCP SDK ≥ 1.27.1
