/**
 * Express Application Factory
 *
 * Creates and configures the Express application as a security gateway
 * for the MCP server. Express handles routing and security middleware,
 * while MCP protocol handling is fully delegated to the SDK via the
 * StreamableHttpTransport.
 *
 * Layer responsibilities:
 *   Express App:              Security middleware, routing, health checks
 *   StreamableHttpTransport:  Session lifecycle, transport instance management
 *   SDK Transport:            MCP protocol (JSON-RPC, SSE, session headers, Content-Type, Accept)
 *   McpServer:                Business logic (tools, resources, prompts)
 *
 * Security middleware stack (applied at Express level):
 * 1. DNS Rebinding Protection (MUST — not handled by SDK)
 * 2. Rate Limiting (not handled by SDK)
 * 3. Protocol Version Validation (early rejection before SDK)
 *
 * Protocol validation handled by SDK (removed from Express stack):
 * - Content-Type validation
 * - Accept header validation
 * - JSON-RPC structure validation
 *
 * @module server/http/express-app
 */

import express from "express";
import helmet from "helmet";
import { isLocalHost, stripTrailingSlashes } from "../../utils/string-helpers.js";
import { getFrameworkConfig } from "../../config/index.js";
import cors from "cors";
import { logger as baseLogger } from "../../logger/index.js";

// Session Management
import type { SessionManager } from "../session/index.js";

// Security Middleware (SDK handles Content-Type, Accept, JSON-RPC)
import {
  createRateLimiter,
  validateProtocolVersion,
  dnsRebindingProtection,
  createAuthMiddleware,
  apiAccessLog,
  rejectEncodedRequestBodies,
} from "../middleware/index.js";

// Auth
import type { AuthOptions, OAuthServerProvider } from "../auth/types.js";
import { isFullOAuthProvider } from "../auth/types.js";
import { OAUTH_ISSUER_LOCAL, parseClientRedirectUri } from "../auth/oauth/http.js";
import { isClientIdentifierUrl } from "../auth/oauth/client-metadata.js";
import { DPOP_NONCE_HEADER } from "../auth/oauth/dpop.js";

// Routes
import {
  createHealthRouter,
  createMetricsRouter,
  createOAuthRouter,
  protectedResourceMetadataUrl,
} from "../routes/index.js";
import { createStreamableHttpRouter } from "../routes/streamable-http-router.js";
import { createSseRouter, isSseEnabled } from "../routes/sse-router.js";
import { SseRequestHandler } from "../transport/sse/handler.js";
import {
  TRANSPORT_LOG_COMPONENTS,
  TRANSPORT_ROUTES,
  MCP_HEADERS,
  SESSION_ID_QUERY_PARAMS,
} from "../transport/constants.js";
import type { SessionFactory } from "../transport/types.js";
import type { StreamableHttpTransportOptions } from "../transport/streamable-http/index.js";
import type { ReadinessConfig } from "../server-options.js";
import type { EventStore } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { errorMessage } from "../../utils/error-helpers.js";
import { HttpStatus, JsonRpcErrorCode } from "../../errors/index.js";
import { TransportErrorMessage } from "../../errors/core/messages.js";
import { sendJsonRpcError } from "../transport/json-rpc-response.js";
import { callerScope } from "../auth/caller.js";

const logger = baseLogger.child({
  component: TRANSPORT_LOG_COMPONENTS.HTTP_SERVER,
});

const LogMessages = {
  SSE_ENDPOINTS_MOUNTED: "Mounting SSE endpoints at %s, %s and %s",
  UNHANDLED_MIDDLEWARE_ERROR: "Unhandled Express middleware error: %s",
  REQUEST_BODY_REFUSED: "Request body refused with %d: %s",
  CORS_HTTP_CREDENTIALS:
    "CORS credentials enabled with non-localhost HTTP origin(s): %s — credentials over plain HTTP expose tokens to network sniffing",
} as const;

/**
 * Dedicated low-capacity limits for the OAuth endpoints (`/authorize`, `/token`, …),
 * separate from the MCP transport limiter, to slow credential brute-forcing (CWE-307).
 */
const AUTH_RATE_LIMIT_MAX = 30;
const AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Known W3C Content Security Policy directive names.
 * Used to validate user-provided CSP strings against typos and injection.
 * @see https://www.w3.org/TR/CSP3/
 */
const KNOWN_CSP_DIRECTIVES = new Set([
  "default-src",
  "script-src",
  "script-src-elem",
  "script-src-attr",
  "style-src",
  "style-src-elem",
  "style-src-attr",
  "img-src",
  "font-src",
  "connect-src",
  "media-src",
  "object-src",
  "frame-src",
  "child-src",
  "worker-src",
  "manifest-src",
  "prefetch-src",
  "frame-ancestors",
  "form-action",
  "base-uri",
  "navigate-to",
  "sandbox",
  "report-uri",
  "report-to",
  "plugin-types",
  "block-all-mixed-content",
  "upgrade-insecure-requests",
  "require-sri-for",
  "require-trusted-types-for",
  "trusted-types",
]);

// ============================================================================
// Express App Factory
// ============================================================================

/**
 * Options for Express application creation.
 */
export interface ExpressAppOptions {
  /** Operate in stateless mode (no session IDs). Default: false */
  readonly stateless?: boolean | undefined;

  /** Event store for stream resumability (stateful only) */
  readonly eventStore?: EventStore | undefined;

  /** Prefer JSON responses over SSE for simple request-response. Default: false */
  readonly enableJsonResponse?: boolean | undefined;

  /** Readiness endpoint configuration */
  readonly health?: ReadinessConfig | undefined;

  /**
   * Resolved trust proxy value for Express.
   * - `number` for hop count
   * - `string` for IP/CIDR/keyword (possibly comma-separated)
   * - `undefined` when disabled
   */
  readonly trustProxy?: (string | number) | undefined;

  /**
   * CORS allowed origins.
   * - `undefined` — CORS disabled (no Access-Control headers)
   * - `string[]` — List of allowed origins (e.g. `['https://app.example.com']`)
   * - Use `['*']` to allow all origins (not recommended for production)
   */
  readonly corsOrigin?: readonly string[] | undefined;

  /** Allow credentials in CORS requests. Only effective when corsOrigin is set. */
  readonly corsCredentials?: boolean | undefined;

  /**
   * Enable HSTS header (tri-state).
   * - `true`/`false` — force on/off
   * - `undefined` — defaults to `tlsTerminated` (on when the framework terminates TLS)
   */
  readonly helmetHsts?: boolean | undefined;

  /**
   * Whether the framework itself terminates TLS (`transport.mode: "https"`), as opposed to
   * plain HTTP or HTTPS fronted by a reverse proxy. Drives the HSTS default when `helmetHsts`
   * is unset — the header only makes sense on a connection the framework serves over TLS.
   */
  readonly tlsTerminated?: boolean | undefined;

  /**
   * Content Security Policy.
   * - `undefined` — Helmet default CSP
   * - `'false'` — Disable CSP
   * - Custom string — CSP directives
   */
  readonly helmetCsp?: string | undefined;

  /**
   * Maximum request body size for `express.json()` middleware.
   * Accepts Express size strings (e.g. `'1mb'`, `'500kb'`, `'2mb'`).
   * @default '1mb'
   */
  readonly bodyLimit?: string | undefined;

  /**
   * X-Frame-Options header.
   * - `'DENY'` — Never allow framing (default)
   * - `'SAMEORIGIN'` — Allow from same origin
   * - `'false'` — Disable X-Frame-Options
   */
  readonly helmetFrameOptions?: ("DENY" | "SAMEORIGIN" | "false") | undefined;

  /**
   * Authentication configuration.
   * When provided, enables OAuth 2.1 endpoints and/or bearer token validation.
   * Health and metrics endpoints remain unauthenticated for probe access.
   */
  readonly auth?: AuthOptions | undefined;

  /**
   * Optional hook to register additional Express routes on the app.
   *
   * Runs after global security headers (Helmet/CORS/JSON) and the OAuth router,
   * but **before** health, metrics, and MCP transport routes are mounted.
   *
   * Security scope: DNS-rebinding protection, rate limiting, and auth middleware
   * are all scoped to `/mcp` only — they do NOT apply to routes registered here.
   * Consumer is responsible for authenticating and protecting any routes added
   * via this hook.
   */
  readonly configureApp?: ((app: express.Application) => void) | undefined;
}

// ============================================================================
// Private Setup Helpers
// ============================================================================

/**
 * Configures security headers (Helmet), CORS, encoded-body rejection, and JSON body parser.
 */
function setupSecurityMiddleware(app: express.Application, options?: ExpressAppOptions): void {
  setupHelmet(app, options);
  setupCors(app, options);

  app.use(rejectEncodedRequestBodies);
  app.use(express.json({ limit: options?.bodyLimit ?? "1mb" }));
}

/**
 * The CSP option for Helmet, from `MCP_HELMET_CSP`: `"false"` disables it, and a policy replaces the
 * directives it names. Helmet merges the directives it is given into its defaults, so every other
 * directive keeps its default.
 */
function buildCspOption(helmetCsp: string | undefined): false | { directives: Record<string, string[]> } {
  if (helmetCsp === "false") {
    logger.warn("Content Security Policy (CSP) is disabled via configuration — this reduces XSS protection");
    return false;
  }

  const directives = helmetCsp ? parseCspDirectives(helmetCsp) : {};
  // form-action 'self' keeps the login form from posting anywhere else: without it, browsers allow
  // form submissions to any origin, enabling login CSRF (an attacker page submits credentials
  // cross-origin to /authorize/local). Helmet's defaults carry it; should the installed version's
  // lack it, it is added here, unless the configured policy names form-action itself. Only when
  // missing: Helmet throws on a directive it already has ("duplicate directive"), since it treats the
  // kebab-case and camelCase spellings as the same directive.
  // getDefaultDirectives() returns string-array values at runtime; cast is safe.
  const defaults = helmet.contentSecurityPolicy.getDefaultDirectives() as Record<string, string[]>;
  if (!("form-action" in directives) && !("form-action" in defaults)) {
    directives["form-action"] = ["'self'"];
  }
  return { directives };
}

/** The directives of a policy string such as `"default-src 'self'; frame-ancestors 'none'"`. */
function parseCspDirectives(policy: string): Record<string, string[]> {
  const directives: Record<string, string[]> = {};
  for (const part of policy.split(";")) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (!name) continue;
    if (!KNOWN_CSP_DIRECTIVES.has(name)) {
      logger.warn('Unknown CSP directive "%s" — skipping. Check for typos in MCP_HELMET_CSP.', name);
      continue;
    }
    directives[name] = values;
  }
  return directives;
}

/** Security headers. */
function setupHelmet(app: express.Application, options?: ExpressAppOptions): void {
  // Build frameguard option. 'false' disables X-Frame-Options (not recommended).
  const frameguardOption: { action: "deny" | "sameorigin" } | false =
    options?.helmetFrameOptions === "SAMEORIGIN"
      ? { action: "sameorigin" }
      : options?.helmetFrameOptions === "false"
        ? false
        : { action: "deny" };

  // HSTS is tri-state: honor an explicit setting, otherwise default it to whether the
  // framework itself terminates TLS. Sending Strict-Transport-Security only makes sense on
  // a connection we serve over HTTPS; on plain HTTP it is ignored by browsers, and behind a
  // TLS-terminating proxy the proxy owns the header.
  const hstsEnabled = options?.helmetHsts ?? options?.tlsTerminated ?? false;

  app.use(
    helmet({
      strictTransportSecurity: hstsEnabled ? { maxAge: 15552000, includeSubDomains: true } : false,
      contentSecurityPolicy: buildCspOption(options?.helmetCsp),
      ...(frameguardOption !== false ? { frameguard: frameguardOption } : { frameguard: false }),
      referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    }),
  );

  // Warn when the framework terminates TLS but HSTS is nonetheless off (operator set it to
  // false explicitly) — the HTTPS connection then ships no Strict-Transport-Security header,
  // leaving clients open to SSL-strip on later visits.
  if (!hstsEnabled && options?.tlsTerminated) {
    logger.warn(
      "HSTS (Strict-Transport-Security) is disabled while the server terminates TLS. " +
        "Remove MCP_HELMET_HSTS=false to enable it, or ensure an upstream sets the header.",
    );
  }
}

/** Cross-origin access, only for the configured origins. */
function setupCors(app: express.Application, options?: ExpressAppOptions): void {
  if (!options?.corsOrigin || options.corsOrigin.length === 0) return;

  // CORS spec: credentials=true is invalid with origin='*'
  if (options.corsCredentials && options.corsOrigin.includes("*")) {
    throw new Error(
      'Invalid CORS configuration: credentials cannot be used with wildcard origin "*". ' +
        "Set MCP_CORS_ORIGIN to specific origins when MCP_CORS_CREDENTIALS=true.",
    );
  }

  // Warn about HTTP origins with credentials (tokens exposed to network sniffing)
  if (options.corsCredentials) {
    const insecureOrigins = options.corsOrigin.filter((origin) => {
      try {
        const url = new URL(origin);
        if (url.protocol !== "http:") return false;
        return !isLocalHost(url.hostname);
      } catch {
        return false;
      }
    });
    if (insecureOrigins.length > 0) {
      logger.warn(LogMessages.CORS_HTTP_CREDENTIALS, insecureOrigins.join(", "));
    }
  }

  const origin = options.corsOrigin.includes("*") ? "*" : [...options.corsOrigin];
  app.use(
    cors({
      origin,
      credentials: options.corsCredentials ?? false,
      // Let browser MCP clients read the session ID the SDK returns on initialize —
      // without this it is hidden by the CORS response-header allowlist, so a cross-origin
      // browser client cannot establish a stateful session. The same goes for the challenge
      // of a 401 (RFC 9728 discovery starts from it) and the nonce for the next DPoP proof.
      exposedHeaders: [MCP_HEADERS.SESSION_ID, "WWW-Authenticate", DPOP_NONCE_HEADER],
    }),
  );
}

/**
 * Answers an error no route handled. The body parsers throw one with a 4xx status for a request
 * they refuse: that is the caller's mistake and says so, in words of our own, as the parser's
 * message can quote the body. Anything else is our failure and says nothing about itself.
 */
function answerMiddlewareError(err: Error & { status?: unknown; type?: unknown }, res: express.Response): void {
  const { status } = err;
  if (typeof status !== "number" || status < 400 || status >= 500) {
    logger.error(LogMessages.UNHANDLED_MIDDLEWARE_ERROR, err.stack ?? err.message);
    sendJsonRpcError(
      res,
      HttpStatus.INTERNAL_SERVER_ERROR,
      JsonRpcErrorCode.INTERNAL_ERROR,
      TransportErrorMessage.INTERNAL_ERROR,
    );
    return;
  }

  logger.debug(LogMessages.REQUEST_BODY_REFUSED, status, err.type);
  if (err.type === "entity.parse.failed") {
    sendJsonRpcError(res, status, JsonRpcErrorCode.PARSE_ERROR, TransportErrorMessage.INVALID_JSON_BODY);
  } else if (status === HttpStatus.PAYLOAD_TOO_LARGE) {
    sendJsonRpcError(res, status, JsonRpcErrorCode.INVALID_REQUEST, TransportErrorMessage.BODY_TOO_LARGE);
  } else {
    sendJsonRpcError(res, status, JsonRpcErrorCode.INVALID_REQUEST, TransportErrorMessage.BODY_UNREADABLE);
  }
}

/**
 * The endpoints clients connect to — each is announced as an OAuth protected resource of its
 * own (RFC 9728): the Streamable HTTP endpoint and the legacy SSE endpoint.
 */
const PROTECTED_RESOURCE_PATHS: readonly string[] = [TRANSPORT_ROUTES.MCP, TRANSPORT_ROUTES.SSE];

/**
 * The path the server is reached under: the path of `MCP_BASE_URL`, empty without one. A
 * reverse proxy that serves the server at `https://mcp.example.com/app/client` passes the
 * path on unchanged, so the MCP and OAuth routes are mounted below it. Health and metrics
 * stay at the root, where probes and scrapers reach the server directly.
 */
function basePath(): string {
  const { MCP_BASE_URL } = getFrameworkConfig();
  return MCP_BASE_URL ? stripTrailingSlashes(new URL(MCP_BASE_URL).pathname) : "";
}

/**
 * Creates middleware that auto-registers unknown OAuth clients at /authorize.
 *
 * Handles two common scenarios:
 * 1. Clients that skip Dynamic Client Registration (e.g., VS Code with cached credentials)
 * 2. Stale client_ids after server restart (in-memory store cleared)
 *
 * Security constraints:
 * - redirect_uri must use https: (or http: for localhost only)
 * - Dangerous schemes (javascript:, data:, file:) are rejected
 * - A client with a name keeps the redirect URIs it registered
 * - This is safe because /register already allows open registration — this middleware
 *   does the same thing lazily. The SDK authorize handler then finds the client and
 *   proceeds normally.
 * - A client that identifies itself by URL is not registered this way while the server
 *   accepts metadata documents (`metadataDocuments`): it is what its document says, or
 *   nothing. With documents switched off, a URL is an identifier like any other — which is
 *   also what keeps a client working that remembered its URL from before the switch.
 */
/** Maximum redirect_uris stored per client — prevents unbounded accumulation (CWE-770). */
const MAX_REDIRECT_URIS_PER_CLIENT = 20;

function createClientAutoRegistration(
  provider: OAuthServerProvider,
  metadataDocuments: boolean,
): express.RequestHandler {
  return async (req, res, next) => {
    try {
      // typeof narrowing instead of a cast — Express yields an array for
      // repeated query params (?client_id=a&client_id=b), which a plain
      // `as string` would let through unchecked.
      const clientId = typeof req.query.client_id === "string" ? req.query.client_id : undefined;
      const redirectUri = typeof req.query.redirect_uri === "string" ? req.query.redirect_uri : undefined;

      if (!clientId || !redirectUri || !provider.clientsStore.registerClient) {
        next();
        return;
      }

      // Where metadata documents are accepted, a URL as client_id says "my metadata is
      // published there". Whether such a client exists is for that document to say — it is
      // never registered on a request's say-so. When the document cannot be had, the person
      // in front of the browser is told so in words (the SDK would answer with a JSON error).
      if (metadataDocuments && isClientIdentifierUrl(clientId)) {
        if (await provider.clientsStore.getClient(clientId)) {
          next();
          return;
        }
        res.setHeader("Cache-Control", "no-store");
        res
          .status(400)
          .type("text/plain")
          .send(
            "This application identifies itself by its web address, but this server could not confirm it " +
              "there. Try again in a moment. If it keeps happening, the operator of this server finds the " +
              "reason in the server's log.",
          );
        return;
      }

      // Validate redirect_uri scheme to prevent open-redirect attacks (CWE-601)
      const redirectUrl = parseClientRedirectUri(redirectUri);
      if (redirectUrl === null) {
        logger.warn("Rejected auto-registration for client %s: invalid redirect_uri scheme", clientId);
        next();
        return;
      }

      const existing = await provider.clientsStore.getClient(clientId);

      if (!existing) {
        // Unknown client — auto-register with the requested redirect_uri
        // @type-narrowing: constructing minimal OAuthClientInformationFull
        await provider.clientsStore.registerClient({
          client_id: clientId,
          redirect_uris: [redirectUri],
          client_id_issued_at: Math.floor(Date.now() / 1000),
        } as Parameters<typeof provider.clientsStore.registerClient>[0]);
        logger.debug("Auto-registered unknown client %s at /authorize", clientId);
      } else if (!existing.redirect_uris.includes(redirectUri)) {
        if (existing.client_name !== undefined) {
          // The login page shows the name, so it must not vouch for an address anyone can add by asking.
          // Loopback needs no adding: the SDK accepts any port there.
          if (!isLocalHost(redirectUrl.hostname)) {
            logger.warn("Not adding a redirect_uri to the named client %s: it has to register it", clientId);
          }
        } else if (existing.redirect_uris.length >= MAX_REDIRECT_URIS_PER_CLIENT) {
          logger.warn(
            "Rejected redirect_uri update for client %s: limit of %d reached",
            clientId,
            MAX_REDIRECT_URIS_PER_CLIENT,
          );
        } else {
          // A client registered here earlier, nameless: the page only shows the address it returns to.
          await provider.clientsStore.registerClient({
            ...existing,
            redirect_uris: [...existing.redirect_uris, redirectUri],
          });
          logger.debug("Updated client %s redirect_uris at /authorize", clientId);
        }
      }
    } catch (err) {
      // Non-fatal — let the SDK handler deal with the original request
      logger.debug("Client auto-registration failed: %s", errorMessage(err, "unknown error"));
    }
    next();
  };
}

/**
 * Mounts MCP transport routes: Legacy SSE, security middleware stack,
 * SSE fallback on /mcp, and Streamable HTTP router.
 */
function setupMcpRoutes(
  app: express.Application,
  sessionFactory: SessionFactory,
  sessionManager: SessionManager,
  options?: ExpressAppOptions,
): void {
  const base = basePath();
  const resourcePaths = PROTECTED_RESOURCE_PATHS.map((path) => base + path);

  // ===== Legacy SSE Transport Routes (optional) =====
  // Mount BEFORE the MCP middleware stack to avoid Streamable HTTP validation
  // Deprecated HTTP+SSE transport from protocol 2024-11-05
  if (isSseEnabled()) {
    logger.trace(
      LogMessages.SSE_ENDPOINTS_MOUNTED,
      base + TRANSPORT_ROUTES.MCP_MESSAGE,
      base + TRANSPORT_ROUTES.SSE,
      base + TRANSPORT_ROUTES.SSE_MESSAGE,
    );
  }

  // ── Build auth middleware once — shared by SSE routes and /mcp ─────────────
  // Building it once avoids duplicating the construction logic for two route groups.
  let sharedAuthMiddleware: ReturnType<typeof createAuthMiddleware> | undefined;
  if (options?.auth && options.auth.enabled !== false) {
    const { provider, headerName, requiredScopes, onAuthenticated } = options.auth;
    if (headerName !== undefined && headerName === "") {
      logger.warn(
        "AuthOptions.headerName is an empty string — falling back to Bearer auth. Set a non-empty header name or remove the option.",
      );
    }
    const useCustomHeader = headerName !== undefined && headerName !== "" && !isFullOAuthProvider(provider);
    // Resource Metadata URL (RFC 9728) is always auto-derived from the issuer origin for full
    // OAuth providers (the issuer comes from the public base URL, MCP_BASE_URL); N/A for custom
    // headers. Each protected endpoint is announced as a resource of its own — the metadata a
    // client is pointed to must name the URL it asked for — and the routes below an endpoint
    // (its message route) belong to that endpoint.
    const issuerUrl = !useCustomHeader && isFullOAuthProvider(provider) ? options.auth.issuerUrl : undefined;
    const metadataUrls = issuerUrl
      ? resourcePaths.map((path) => [path, protectedResourceMetadataUrl(issuerUrl, path)] as const)
      : [];
    const originMetadataUrl = issuerUrl && protectedResourceMetadataUrl(issuerUrl, base);
    const resourceMetadataUrl = (req: express.Request): string | undefined =>
      metadataUrls.find(([path]) => req.baseUrl === path || req.baseUrl.startsWith(`${path}/`))?.[1] ??
      originMetadataUrl;
    sharedAuthMiddleware = createAuthMiddleware({
      provider,
      ...(useCustomHeader && headerName ? { tokenSource: { header: headerName } } : {}),
      requiredScopes,
      resourceMetadataUrl,
      onAuthenticated,
      requestAuthenticators: options.auth.requestAuthenticators,
      // DPoP proofs are made for the URL clients address — which only the public base URL tells.
      ...(options.auth.dpop &&
        options.auth.issuerUrl && {
          dpop: { verifier: options.auth.dpop.verifier, publicOrigin: options.auth.issuerUrl.origin },
        }),
    });
  }

  // Single shared rate limiter for all MCP transport routes (SSE + /mcp).
  // One instance = one shared bucket per client IP — prevents bypassing the
  // limit by splitting requests between endpoints (CWE-770).
  const mcpRateLimiter = createRateLimiter({ trustProxyConfigured: options?.trustProxy !== undefined });

  // ── SSE routes: DNS rebinding + rate limiting + auth ───────────────────────
  // Always mounted — returns 501 when SSE is disabled (ensures DNS rebinding protection).
  const sseRoutes = [TRANSPORT_ROUTES.SSE, TRANSPORT_ROUTES.SSE_MESSAGE, TRANSPORT_ROUTES.MCP_MESSAGE].map(
    (path) => base + path,
  );
  app.use(sseRoutes, dnsRebindingProtection); // 1. DNS Rebinding Protection (MUST)
  app.use(sseRoutes, mcpRateLimiter); // 2. Rate Limiting (shared bucket with /mcp)
  if (sharedAuthMiddleware) {
    app.use(sseRoutes, sharedAuthMiddleware); // 3. Auth (when configured)
  }
  app.use(base || "/", createSseRouter(sessionFactory, sessionManager));

  // ===== MCP Transport Routes =====
  // Streamable HTTP transport on /mcp endpoint
  // Security middleware (Express level — not handled by SDK)
  const mcpRoute = base + TRANSPORT_ROUTES.MCP;
  app.use(mcpRoute, dnsRebindingProtection); // 1. DNS Rebinding Protection (MUST)
  app.use(mcpRoute, mcpRateLimiter); // 2. Rate Limiting (shared bucket with SSE routes)
  if (sharedAuthMiddleware) {
    app.use(mcpRoute, sharedAuthMiddleware); // 3. Auth (when configured)
  }

  app.use(mcpRoute, validateProtocolVersion); // 4. Protocol Version (early rejection)
  // Note: Content-Type, Accept, and JSON-RPC validation are handled by the SDK
  // transport internally — no need to duplicate here.

  // ===== Legacy SSE Fallback on /mcp (behind security middleware) =====
  // Intercepts GET /mcp with Accept: text/event-stream and no session ID.
  // Must be BEFORE the Streamable HTTP router so legacy SSE clients are handled
  // before the SDK transport sees the request.
  if (isSseEnabled()) {
    const sseHandler = new SseRequestHandler(sessionFactory, sessionManager);
    app.get(mcpRoute, (req, res, next) => {
      const hasSession = req.headers[MCP_HEADERS.SESSION_ID] || SESSION_ID_QUERY_PARAMS.some((p) => req.query[p]);
      const wantsSSE = (req.headers.accept || "").includes("text/event-stream");

      if (!hasSession && wantsSSE) {
        void sseHandler.handleConnection(req, res, base + TRANSPORT_ROUTES.MCP_MESSAGE);
      } else {
        next();
      }
    });
  }

  // MCP route handler — delegates to SDK via StreamableHttpTransport
  const handlerOptions: StreamableHttpTransportOptions = {
    stateless: options?.stateless,
    eventStore: options?.eventStore,
    enableJsonResponse: options?.enableJsonResponse,
  };
  app.use(mcpRoute, createStreamableHttpRouter(sessionFactory, sessionManager, handlerOptions));
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Creates and configures the Express application.
 *
 * The returned app is fully configured with security middleware
 * and route handlers. MCP protocol validation (Content-Type, Accept,
 * JSON-RPC) is delegated to the SDK transport via StreamableHttpTransport.
 *
 * @param sessionFactory - Factory to create McpSession instances
 * @param sessionManager - Unified session manager (owned by McpServer)
 * @param options - Application configuration options
 * @returns Configured Express application
 */
export function createExpressApp(
  sessionFactory: SessionFactory,
  sessionManager: SessionManager,
  options?: ExpressAppOptions,
): express.Application {
  const app = express();

  // Trust Proxy — must be set BEFORE any middleware that reads req.ip or req.protocol
  if (options?.trustProxy !== undefined) {
    app.set("trust proxy", options.trustProxy);
  }

  // Who is asking — for whatever runs on the request's behalf without being handed it (tool
  // handlers, provider methods). After trust proxy, which decides what `req.ip` is.
  app.use(callerScope);

  // API Access Log — mounted first so every request is captured, including ones
  // later rejected by DNS-rebinding protection, auth, or rate limiting.
  app.use(apiAccessLog);

  setupSecurityMiddleware(app, options);

  // ===== OAuth Router (before health routes, needs express.json()) =====
  if (options?.auth && options.auth.enabled !== false && isFullOAuthProvider(options.auth.provider)) {
    if (!options.auth.issuerUrl) {
      throw new Error("issuerUrl is required when using a full OAuth provider");
    }

    // Dedicated low-capacity rate limiter for auth endpoints (see constants above).
    const authRateLimiter = createRateLimiter({
      max: AUTH_RATE_LIMIT_MAX,
      windowMs: AUTH_RATE_LIMIT_WINDOW_MS,
      // options is narrowed to defined by the enclosing `if (options?.auth && …)`.
      trustProxyConfigured: options.trustProxy !== undefined,
    });
    const base = basePath();
    const oauthRoutes = ["/authorize", "/token", "/register", "/revoke", "/callback"].map((path) => base + path);
    app.use(oauthRoutes, dnsRebindingProtection); // DNS Rebinding Protection on all auth endpoints
    app.use(oauthRoutes, authRateLimiter);

    // The issuer identifier this server announces, made known to the handlers that have to
    // name it or recognise it: the ones that send the user agent back to the client put it
    // into the authorization response (RFC 9207), the token and revocation endpoints expect
    // it as the audience of a client assertion and as the origin a DPoP proof is made for.
    // They take it from here, so it is always the very identifier the metadata announces.
    const issuer = options.auth.issuerUrl.href;
    app.use(
      ["/callback", "/authorize/local", "/token", "/revoke"].map((path) => base + path),
      (_req, res, next) => {
        res.locals[OAUTH_ISSUER_LOCAL] = issuer;
        next();
      },
    );

    // Auto-register unknown clients at /authorize (before SDK router handles it).
    // Handles clients with cached credentials that skip /register.
    app.get(
      base + "/authorize",
      createClientAutoRegistration(options.auth.provider, options.auth.clientIdMetadataDocuments === true),
    );

    app.use(
      createOAuthRouter({
        provider: options.auth.provider,
        issuerUrl: options.auth.issuerUrl,
        scopesSupported: options.auth.scopesSupported ?? options.auth.requiredScopes,
        clientCredentialsHandler: options.auth.clientCredentialsHandler,
        clientCredentialsRevocationHandler: options.auth.clientCredentialsRevocationHandler,
        clientAssertion: options.auth.clientAssertion,
        clientIdMetadataDocuments: options.auth.clientIdMetadataDocuments,
        dpop: options.auth.dpop,
        basePath: base,
        resourcePaths: PROTECTED_RESOURCE_PATHS.map((path) => base + path),
      }),
    );

    // Where upstream providers send the person back to after signing in there.
    if (options.auth.callbackHandler) {
      app.get(base + "/callback", options.auth.callbackHandler);
    }

    // Starts a sign-in at the provider picked on the login page (a form POST from that page).
    if (options.auth.upstreamLoginHandler) {
      app.post(
        base + "/authorize/upstream",
        express.urlencoded({ extended: false }),
        options.auth.upstreamLoginHandler,
      );
    }

    // Optional local username/password login (unified login page → isolated session).
    // Needs urlencoded form-body parsing for the POSTed credentials.
    if (options.auth.localLoginHandler) {
      app.post(base + "/authorize/local", express.urlencoded({ extended: false }), options.auth.localLoginHandler);
    }
  }

  // ===== Consumer App Customization Hook =====
  if (options?.configureApp) {
    options.configureApp(app);
  }

  // ===== Health & Metrics Routes (exempt from auth and rate limiting) =====
  app.use(
    createHealthRouter({
      sessionManager,
      readinessCheck: options?.health?.readinessCheck,
      checkTimeoutMs: options?.health?.checkTimeoutMs,
      serviceLabel: options?.health?.serviceLabel,
      sseEnabled: isSseEnabled(),
    }),
  );
  app.use(createMetricsRouter());

  setupMcpRoutes(app, sessionFactory, sessionManager, options);

  // ===== Global Error Handler (must be LAST) =====
  // Express identifies error handlers by the 4-parameter signature.
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    answerMiddlewareError(err, res);
  });

  return app;
}
