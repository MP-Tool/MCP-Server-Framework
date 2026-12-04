/**
 * OAuth Router Middleware
 *
 * Mounts the OAuth 2.1 authorization server endpoints when a full OAuth provider is
 * configured. Built from the SDK's individual handlers — the same ones `mcpAuthRouter()`
 * wires up — so the framework can extend what the SDK router fixes in place:
 *
 * - the `client_credentials` grant, answered by a framework handler in front of the SDK
 *   token handler (the SDK implements `authorization_code` and `refresh_token` only),
 * - client authentication beyond a secret in the request body: HTTP Basic, and a signed
 *   assertion (`private_key_jwt`),
 * - DPoP proofs at the token endpoint, and
 * - the metadata documents, which additionally announce the supported scopes, the extra
 *   grant type, RFC 9207 issuer identification, and all of the above.
 *
 * Routes mounted:
 * - `GET /authorize` — Authorization endpoint
 * - `POST /token` — Token endpoint
 * - `POST /register` — Dynamic client registration
 * - `POST /revoke` — Token revocation
 * - `GET /.well-known/oauth-authorization-server` — Authorization Server Metadata (RFC 8414)
 * - `GET /.well-known/oauth-protected-resource` — Protected Resource Metadata (RFC 9728)
 *
 * Only created when the provider is a full `OAuthServerProvider`
 * (detected via {@link isFullOAuthProvider}).
 *
 * @module server/routes/oauth-router
 */

import cors from "cors";
import express, { type Request, type RequestHandler, type Response } from "express";
import type { OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthMetadata, OAuthProtectedResourceMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import { createOAuthMetadata } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";

import { logger as baseLogger } from "../../logger/index.js";
import { logAuditEvent } from "../../logger/audit/index.js";
import { stripTrailingSlashes } from "../../utils/string-helpers.js";
import type { ClientAssertionSupport, DpopSupport } from "../auth/types.js";
import { authorizationHeader, BASIC_CHALLENGE, noStore, parseBasicAuth } from "../auth/oauth/client-auth.js";
import { answerTooManyRequestsWith429 } from "../auth/caller.js";
import { INSECURE_ISSUER_ENV, insecureHttpAllowed } from "../auth/oauth/http.js";

// ============================================================================
// Logger
// ============================================================================

const LOG_COMPONENT = "oauth-router";

const LogMessages = {
  // Issuer is logged once by server-runtime's "OAuth authentication enabled (issuer: …)".
  MOUNTED: "OAuth router mounted (grant types: %s)",
  INSECURE_ISSUER:
    "SECURITY: the OAuth issuer %s is served over plain HTTP because %s is set. Credentials and tokens are " +
    "only protected if the network below encrypts the traffic (e.g. Tailscale, WireGuard). Prefer HTTPS.",
} as const;

const logger = baseLogger.child({ component: LOG_COMPONENT });

// ============================================================================
// Types
// ============================================================================

/**
 * Options for creating the OAuth router.
 */
export interface OAuthRouterOptions {
  /** Full OAuth server provider (must have `clientsStore`) */
  readonly provider: OAuthServerProvider;

  /**
   * OAuth issuer URL (Authorization Server identifier).
   * Required by the MCP SDK for Authorization Server Metadata (RFC 8414).
   */
  readonly issuerUrl: URL;

  /**
   * Scopes supported by this authorization server.
   * Advertised in the Authorization Server Metadata document.
   */
  readonly scopesSupported?: readonly string[] | undefined;

  /**
   * Handler for the `client_credentials` grant. When set it is mounted in front of the SDK
   * token handler and the grant type is announced in the metadata.
   */
  readonly clientCredentialsHandler?: RequestHandler | undefined;

  /**
   * Handler for the revocation of `client_credentials` tokens. When set it is mounted in
   * front of the SDK revocation handler.
   */
  readonly clientCredentialsRevocationHandler?: RequestHandler | undefined;

  /**
   * Client authentication with a key (`private_key_jwt`). Its handler is mounted in front
   * of the token and revocation endpoints, and the method is announced in the metadata.
   */
  readonly clientAssertion?: ClientAssertionSupport | undefined;

  /**
   * Whether the provider's client store resolves clients that identify themselves by URL
   * (Client ID Metadata Documents). Announced in the metadata — which is what makes a
   * client use it — so set it only when the store really does.
   */
  readonly clientIdMetadataDocuments?: boolean | undefined;

  /**
   * DPoP (RFC 9449). Its token handler is mounted in front of the token endpoint, and the
   * accepted proof algorithms are announced in the metadata.
   */
  readonly dpop?: DpopSupport | undefined;

  /**
   * Paths of the protected endpoints of this server (e.g. `/mcp`). Each is announced as a
   * resource of its own, with Protected Resource Metadata at its RFC 9728 location
   * (`/.well-known/oauth-protected-resource<path>`). The server's origin is always
   * announced as a resource too.
   */
  readonly resourcePaths?: readonly string[] | undefined;

  /**
   * Path the server is reached under (the path of `MCP_BASE_URL`, e.g. `/app/client`); empty
   * at the root. The endpoints are mounted and announced below it, and it is the resource the
   * server's own Protected Resource Metadata names. Defaults to the path of `issuerUrl`.
   */
  readonly basePath?: string | undefined;
}

/** The path the endpoints are mounted below: the one given, or else the issuer's. */
function basePathOf(options: OAuthRouterOptions): string {
  return options.basePath ?? stripTrailingSlashes(options.issuerUrl.pathname);
}

// ============================================================================
// Protected Resource Metadata (RFC 9728)
// ============================================================================

/**
 * Where the Protected Resource Metadata of one of this server's endpoints is served — the
 * URL to announce as `resource_metadata` when that endpoint answers 401.
 *
 * RFC 9728 §3: the well-known segment is inserted between the host and the path of the
 * resource identifier. §3.3: the `resource` in the document must be the very URL the client
 * requested, so each endpoint has a document of its own.
 *
 * @param issuerUrl - The server's public base URL
 * @param resourcePath - Path of the protected endpoint; omit for the server's origin
 */
export function protectedResourceMetadataUrl(issuerUrl: URL, resourcePath = ""): string {
  return `${issuerUrl.origin}/.well-known/oauth-protected-resource${stripTrailingSlashes(resourcePath)}`;
}

// ============================================================================
// Client Authentication (RFC 6749 §2.3.1)
// ============================================================================

/** Client authentication methods of the token and revocation endpoints that rest on the SDK's handlers. */
const CLIENT_AUTH_METHODS = ["client_secret_basic", "client_secret_post", "none"] as const;

/**
 * Lets a client authenticate with HTTP Basic at the endpoints the SDK serves.
 *
 * Basic is the one method every OAuth server has to support (RFC 6749 §2.3.1), and the one
 * MCP machine clients are expected to find announced. The SDK's handlers read client
 * credentials from the request body only, so a Basic header is carried over into the body
 * here — after which the SDK authenticates the client exactly as it does for
 * `client_secret_post`.
 *
 * Mount it behind a urlencoded body parser and in front of the SDK handler.
 */
function acceptBasicClientAuth(req: Request, res: Response, next: () => void): void {
  const authorization = authorizationHeader(req);
  if (authorization === undefined || !/^Basic\s/i.test(authorization)) {
    next();
    return;
  }

  const refuse = (status: number, error: string, description: string): void => {
    if (status === 401) res.setHeader("WWW-Authenticate", BASIC_CHALLENGE);
    noStore(res);
    res.status(status).json({ error, error_description: description });
  };

  let credentials: ReturnType<typeof parseBasicAuth>;
  try {
    credentials = parseBasicAuth(authorization);
  } catch {
    credentials = undefined;
  }
  if (!credentials) {
    refuse(401, "invalid_client", "Malformed Basic client credentials");
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  // RFC 6749 §2.3: a client must not use more than one authentication method per request.
  if (body["client_secret"] !== undefined) {
    refuse(400, "invalid_request", "Use either HTTP Basic or client_secret in the body, not both");
    return;
  }
  const { primary, literal } = credentials;
  const bodyId = body["client_id"];
  if (bodyId !== undefined && bodyId !== primary.clientId && bodyId !== literal?.clientId) {
    refuse(400, "invalid_request", "client_id in the body does not match the Basic credentials");
    return;
  }
  req.body = { ...body, client_id: primary.clientId, client_secret: primary.clientSecret };

  // RFC 6749 §5.2: a client that authenticated through the Authorization header is answered
  // with 401 and a challenge in the same scheme when its credentials are refused.
  const sendJson = res.json.bind(res);
  res.json = (payload?: unknown): Response => {
    if ((payload as { error?: unknown } | undefined)?.error === "invalid_client") {
      res.setHeader("WWW-Authenticate", BASIC_CHALLENGE);
      res.status(401);
    }
    return sendJson(payload);
  };
  next();
}

// ============================================================================
// Issuer Check
// ============================================================================

/**
 * Rejects an issuer the OAuth endpoints cannot be served on, with a message that says what
 * to do about it.
 *
 * OAuth 2.1 requires the authorization server endpoints to be reached over TLS; only
 * loopback is exempt. The SDK enforces the same rule but fails with a bare
 * "Issuer URL must be HTTPS" from deep inside server start-up, which does not tell an
 * operator running over a private network what their options are.
 *
 * @param issuerUrl - The issuer the server is about to announce
 * @throws When the issuer is plain HTTP on a non-loopback host and the SDK switch is not set
 */
export function assertUsableIssuer(issuerUrl: URL): void {
  const loopback = issuerUrl.hostname === "localhost" || issuerUrl.hostname === "127.0.0.1";
  if (issuerUrl.protocol === "https:" || loopback) return;

  if (!insecureHttpAllowed()) {
    throw new Error(
      `Authentication is enabled, but the server's public URL ${issuerUrl.origin} is not HTTPS. ` +
        `OAuth requires TLS: set MCP_BASE_URL to the https:// address clients use (for example behind a ` +
        `reverse proxy or with a TLS certificate). If the network itself already encrypts the traffic ` +
        `(Tailscale, WireGuard), you can allow a plain-HTTP issuer explicitly by starting the server with the ` +
        `environment variable ${INSECURE_ISSUER_ENV}=true (it is read from the process environment only, ` +
        `not from a .env or config file).`,
    );
  }

  logger.warn(LogMessages.INSECURE_ISSUER, issuerUrl.origin, INSECURE_ISSUER_ENV);
  logAuditEvent({
    category: "config",
    action: "insecure_issuer_allowed",
    outcome: "info",
    detail: { issuer: issuerUrl.origin },
  });
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Builds the Authorization Server Metadata (RFC 8414) this router serves: the SDK's
 * document plus what the framework adds on top of the SDK handlers.
 */
function buildMetadata(options: OAuthRouterOptions): OAuthMetadata {
  const { provider, issuerUrl, scopesSupported, clientCredentialsHandler, clientAssertion, dpop } = options;
  const sdkMetadata = createOAuthMetadata({
    provider,
    issuerUrl,
    ...(scopesSupported && { scopesSupported: [...scopesSupported] }),
  });
  // The SDK puts the endpoints at the root of the issuer's origin, whatever path the issuer has.
  const belowBasePath = (endpoint: string): string =>
    new URL(basePathOf(options) + new URL(endpoint).pathname, endpoint).href;
  const base: OAuthMetadata = {
    ...sdkMetadata,
    authorization_endpoint: belowBasePath(sdkMetadata.authorization_endpoint),
    token_endpoint: belowBasePath(sdkMetadata.token_endpoint),
    ...(sdkMetadata.registration_endpoint && {
      registration_endpoint: belowBasePath(sdkMetadata.registration_endpoint),
    }),
    ...(sdkMetadata.revocation_endpoint && { revocation_endpoint: belowBasePath(sdkMetadata.revocation_endpoint) }),
  };

  // What the token and revocation endpoints really accept (see acceptBasicClientAuth and
  // the client-assertion handler).
  const authMethods = [...CLIENT_AUTH_METHODS, ...(clientAssertion ? ["private_key_jwt"] : [])];
  // RFC 8414 §2: the algorithms have to be named once private_key_jwt is on the list.
  const assertionAlgorithms = clientAssertion && [...clientAssertion.signingAlgorithms];

  return {
    ...base,
    // RFC 9207: authorization responses carry `iss` (see OAUTH_ISSUER_LOCAL).
    authorization_response_iss_parameter_supported: true,
    token_endpoint_auth_methods_supported: authMethods,
    ...(assertionAlgorithms && { token_endpoint_auth_signing_alg_values_supported: assertionAlgorithms }),
    ...(base.revocation_endpoint && {
      revocation_endpoint_auth_methods_supported: authMethods,
      ...(assertionAlgorithms && { revocation_endpoint_auth_signing_alg_values_supported: assertionAlgorithms }),
    }),
    ...(clientCredentialsHandler && {
      grant_types_supported: [...(base.grant_types_supported ?? []), "client_credentials"],
    }),
    // Client ID Metadata Documents: clients use a URL as client_id only where this is announced.
    ...(options.clientIdMetadataDocuments === true && { client_id_metadata_document_supported: true }),
    // RFC 9449 §5.1: announcing the algorithms is how a server says that it does DPoP.
    ...(dpop?.tokenHandler && { dpop_signing_alg_values_supported: [...dpop.verifier.algorithms] }),
  };
}

/**
 * Creates an Express router with OAuth 2.1 endpoints.
 *
 * Delegates to the SDK's handlers for the actual endpoint implementation. The router
 * handles authorization, token exchange, client registration, and discovery metadata.
 *
 * @param options - OAuth router configuration
 * @returns Express request handler (router) with OAuth endpoints
 * @throws When the issuer is not usable for OAuth (see {@link assertUsableIssuer})
 */
export function createOAuthRouter(options: OAuthRouterOptions): RequestHandler {
  const { provider, issuerUrl, scopesSupported, clientCredentialsHandler } = options;

  assertUsableIssuer(issuerUrl);
  const oauthMetadata = buildMetadata(options);
  const pathOf = (endpoint: string): string => new URL(endpoint).pathname;

  const router = express.Router();

  router.use(pathOf(oauthMetadata.authorization_endpoint), authorizationHandler({ provider }));

  // The token endpoint, in the order a request passes through it:
  //   1. DPoP        a proof, when sent, is validated; its key travels with the request
  //   2. assertion   a client that authenticates with a key is authenticated here
  //   3. client_credentials is answered (it reads Basic credentials itself)
  //   4. Basic       credentials are carried over into the body for the SDK
  //   5. the SDK     authorization_code and refresh_token
  const formBody = express.urlencoded({ extended: false });
  const tokenPath = pathOf(oauthMetadata.token_endpoint);
  // Answered from here on already, so they need what the SDK only adds around its own handler:
  // a browser client could not read a refusal otherwise, nor the nonce it comes with.
  router.use(tokenPath, cors());
  // A sign-in hook refused for now is answered 429 — also where the SDK's handler answers.
  router.post(tokenPath, answerTooManyRequestsWith429);
  if (options.dpop?.tokenHandler) router.post(tokenPath, options.dpop.tokenHandler);
  if (options.clientAssertion) router.post(tokenPath, formBody, options.clientAssertion.handler);
  if (clientCredentialsHandler) router.post(tokenPath, formBody, clientCredentialsHandler);
  router.post(tokenPath, formBody, acceptBasicClientAuth);
  router.use(tokenPath, tokenHandler({ provider }));

  // Protected Resource Metadata: one document per protected endpoint, at its RFC 9728
  // location, mounted ahead of the one for the server's origin (which would otherwise
  // answer for every path below it).
  const issuer = new URL(oauthMetadata.issuer);
  const resourceMetadata = (resource: string): OAuthProtectedResourceMetadata => ({
    resource,
    authorization_servers: [oauthMetadata.issuer],
    ...(scopesSupported && { scopes_supported: [...scopesSupported] }),
    // RFC 9728 §2: the proof algorithms the resource accepts, when it accepts bound tokens.
    ...(options.dpop && { dpop_signing_alg_values_supported: [...options.dpop.verifier.algorithms] }),
  });
  for (const resourcePath of options.resourcePaths ?? []) {
    router.use(
      pathOf(protectedResourceMetadataUrl(issuer, resourcePath)),
      metadataHandler(resourceMetadata(new URL(resourcePath, issuer).href)),
    );
  }
  const basePath = basePathOf(options);
  router.use(
    pathOf(protectedResourceMetadataUrl(issuer, basePath)),
    metadataHandler(resourceMetadata(new URL(basePath || "/", issuer).href)),
  );
  // RFC 8414 §3.1: for an issuer with a path, the well-known segment goes between host and path.
  router.use(
    `/.well-known/oauth-authorization-server${stripTrailingSlashes(issuer.pathname)}`,
    metadataHandler(oauthMetadata),
  );

  if (oauthMetadata.registration_endpoint) {
    router.use(
      pathOf(oauthMetadata.registration_endpoint),
      clientRegistrationHandler({ clientsStore: provider.clientsStore }),
    );
  }
  if (oauthMetadata.revocation_endpoint) {
    const revocationPath = pathOf(oauthMetadata.revocation_endpoint);
    // Same order as at the token endpoint: a proven key first, then the machine clients
    // (which read Basic credentials themselves), then Basic for the SDK.
    router.use(revocationPath, cors());
    if (options.clientAssertion) router.post(revocationPath, formBody, options.clientAssertion.handler);
    if (options.clientCredentialsRevocationHandler) {
      router.post(revocationPath, formBody, options.clientCredentialsRevocationHandler);
    }
    router.post(revocationPath, formBody, acceptBasicClientAuth);
    router.use(revocationPath, revocationHandler({ provider }));
  }

  logger.info(LogMessages.MOUNTED, (oauthMetadata.grant_types_supported ?? []).join(", "));

  return router;
}
