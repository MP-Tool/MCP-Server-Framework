/**
 * Auth Middleware — unified token authentication.
 *
 * A single factory that covers every server-side token-auth pattern via two
 * orthogonal options:
 *
 * - **token source** — `"bearer"` (`Authorization: Bearer`) or a custom header (e.g. `X-API-Key`).
 * - **enforcement** — `"required"` (reject with 401/403) or `"optional"` (fall through as anonymous).
 *
 * On success the verified {@link AuthInfo} is attached to `req.auth`, matching the
 * contract of the SDK's bearer-auth middleware. The framework's session layer turns
 * `req.auth` into an {@link AuthContext} during session creation.
 *
 * The standard `required` + `bearer` case delegates to the SDK's `requireBearerAuth`
 * so the RFC 6750 / RFC 9728 `WWW-Authenticate` discovery behavior stays spec-compliant.
 * All other combinations share one generic verification core.
 *
 * Tokens bound to a key of the client (DPoP, RFC 9449) are honoured as such: presented with
 * the `DPoP` scheme and a proof they are checked against it; presented as a plain bearer
 * token they are refused, whichever path the request takes.
 *
 * @module server/middleware/auth-middleware
 */

import type { RequestHandler, Request, Response, NextFunction } from "express";
import { ipKeyGenerator } from "express-rate-limit";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { InsufficientScopeError, InvalidTokenError, OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

import type { AuthContext } from "../auth/auth-context.js";
import type { AuthInfo, AuthenticatedExtra, AuthProvider, RequestAuthenticator } from "../auth/types.js";
import {
  boundKeyOf,
  InvalidDpopProofError,
  publicRequestUrl,
  sendDpopNonce,
  UseDpopNonceError,
  type DpopVerifier,
} from "../auth/oauth/dpop.js";
import { createJsonRpcError, HttpStatus, JsonRpcErrorCode, TransportErrorMessage } from "../../errors/index.js";
import { logger as baseLogger } from "../../logger/index.js";
import { logSecurityEvent } from "./logging.js";
import { createFailureBudget } from "./failure-budget.js";

// `req.auth` is augmented onto Express by the SDK's bearer-auth module (imported above).
// We add the consumer seam for injecting a pre-built AuthContext (e.g. a custom OIDC bridge);
// it is read during session creation in the stateful HTTP handler.
declare module "express-serve-static-core" {
  interface Request {
    /** Pre-built auth context set by consumer middleware; read during session creation. */
    mcp_authenticated_context?: AuthContext;
  }
}

// ============================================================================
// Logger & Constants
// ============================================================================

const LOG_COMPONENT = "auth-middleware";

const LogMessages = {
  CONFIGURED: "Auth middleware configured (source: %s, enforcement: %s, scopes: %s)",
  AUTHENTICATORS: "Header authentication enabled (%s) — accepted in addition to OAuth access tokens",
  VERIFY_ERROR: "Token verification threw: %s",
  AUTHENTICATOR_ERROR: "Request authenticator '%s' threw: %s",
  HOOK_ERROR: "onAuthenticated hook threw — continuing without extra: %s",
} as const;

const logger = baseLogger.child({ component: LOG_COMPONENT });

/** Maximum accepted token length. Longer values are rejected before any verifier call. */
const MAX_TOKEN_LENGTH = 4096;

/**
 * Budget of rejected header credentials per client address before further attempts are
 * answered with 429 — slows guessing and keeps a flood of bad credentials from being relayed
 * to the service that verifies them. Only rejections are charged: a client that authenticates
 * correctly is never limited by this, whatever its request volume.
 */
const HEADER_AUTH_MAX_FAILURES = 20;
const HEADER_AUTH_FAILURE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

// ============================================================================
// Types
// ============================================================================

/** Where the access token is read from. */
export type AuthTokenSource = "bearer" | { readonly header: string };

/** What happens when a token is missing or invalid. */
export type AuthEnforcement = "required" | "optional";

/** Options for {@link createAuthMiddleware}. */
export interface AuthMiddlewareOptions {
  /** Authentication provider (full OAuth provider or a token verifier). */
  readonly provider: AuthProvider;

  /** Token source. @default "bearer" */
  readonly tokenSource?: AuthTokenSource | undefined;

  /** Enforcement mode. @default "required" */
  readonly enforcement?: AuthEnforcement | undefined;

  /**
   * Required scopes. Requests whose token lacks ALL listed scopes are rejected with 403
   * (`required`) or treated as anonymous (`optional`).
   */
  readonly requiredScopes?: readonly string[] | undefined;

  /**
   * Protected Resource Metadata URL (RFC 9728), included in `WWW-Authenticate` headers.
   * Only meaningful for the `bearer` + `required` combination.
   *
   * A server that protects several endpoints announces each as a resource of its own: pass
   * a function that returns the metadata URL for the endpoint a request was made to. It
   * must choose from a fixed set of URLs — never build one from request data.
   */
  readonly resourceMetadataUrl?: string | ((req: Request) => string | undefined) | undefined;

  /**
   * Hook called after successful verification. Its result is merged into `req.auth.extra`.
   * If it throws, the error is logged and the request continues with the original `extra`
   * (hook errors never fail a valid session).
   */
  readonly onAuthenticated?: ((authInfo: AuthInfo) => Promise<AuthenticatedExtra | undefined>) | undefined;

  /**
   * Non-OAuth header authenticators (e.g. an API key). Consulted only for requests without
   * an `Authorization: Bearer` token; when none recognises the request, the regular
   * behaviour for the configured token source applies. Leaving this unset changes nothing.
   */
  readonly requestAuthenticators?: readonly RequestAuthenticator[] | undefined;

  /**
   * Accept access tokens bound to a key of the client (DPoP, RFC 9449): `Authorization: DPoP
   * <token>` together with a proof in the `DPoP` header. Applies to the `bearer` token source.
   *
   * Without it a bound token cannot be used at all — it is refused as a bearer token either way.
   */
  readonly dpop?: DpopResourceOptions | undefined;
}

/** What the middleware needs to check DPoP proofs. */
export interface DpopResourceOptions {
  /** Validates the proofs — the same verifier the token endpoint uses, when both are in one server. */
  readonly verifier: DpopVerifier;
  /**
   * Origin under which clients address this server (e.g. `https://mcp.example.com`). A proof
   * is made for the URL the client called, which behind a reverse proxy is not the URL the
   * request arrives with.
   */
  readonly publicOrigin: string;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Extracts a Bearer token from an `Authorization` header value.
 *
 * @param authHeader - The raw `Authorization` header value
 * @returns The token if the header is a well-formed `Bearer <token>`, else `undefined`
 */
export function extractBearerToken(authHeader: string | undefined): string | undefined {
  if (!authHeader) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader);
  return match ? match[1] : undefined;
}

/** The minimal verifier shape the token paths work with. */
interface AccessTokenVerifier {
  verifyAccessToken: (token: string) => Promise<AuthInfo>;
}

/** Adapts an {@link AuthProvider} to the minimal `{ verifyAccessToken }` verifier shape. */
function toVerifier(provider: AuthProvider): AccessTokenVerifier {
  return { verifyAccessToken: provider.verifyAccessToken.bind(provider) };
}

/**
 * The verifier for tokens presented as plain bearer tokens. A token that is bound to a key
 * is not one: accepting it without the proof would turn it back into something anyone who
 * gets hold of it can use (RFC 9449 §7.2).
 */
function toBearerVerifier(provider: AuthProvider): AccessTokenVerifier {
  const verifier = toVerifier(provider);
  return {
    verifyAccessToken: async (token: string): Promise<AuthInfo> => {
      const authInfo = await verifier.verifyAccessToken(token);
      if (boundKeyOf(authInfo) !== undefined) {
        throw new InvalidTokenError("This access token is bound to a key and must be presented with a DPoP proof");
      }
      return authInfo;
    },
  };
}

/** Extracts the token of an `Authorization: DPoP <token>` header (RFC 9449 §7.1). */
function extractDpopToken(authHeader: string | undefined): string | undefined {
  if (!authHeader) return undefined;
  const match = /^DPoP\s+(\S+)$/i.exec(authHeader);
  return match ? match[1] : undefined;
}

/** Returns the required scopes missing from the token (empty if none required or all present). */
function missingScopes(authInfo: AuthInfo, scopeList: readonly string[] | undefined): string[] {
  if (!scopeList || scopeList.length === 0) return [];
  return scopeList.filter((s) => !authInfo.scopes.includes(s));
}

/**
 * Runs the `onAuthenticated` hook and merges its result into `authInfo.extra`.
 * Never throws — hook errors are logged and the original `authInfo` is returned.
 */
async function applyOnAuthenticated(
  authInfo: AuthInfo,
  hook: AuthMiddlewareOptions["onAuthenticated"],
): Promise<AuthInfo> {
  if (!hook) return authInfo;
  try {
    const extra = await hook(authInfo);
    if (extra) return { ...authInfo, extra: { ...(authInfo.extra ?? {}), ...extra } };
  } catch (err) {
    logger.warn(LogMessages.HOOK_ERROR, err instanceof Error ? err.message : String(err));
  }
  return authInfo;
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Creates an auth middleware for the given token source and enforcement mode.
 *
 * @param options - Auth configuration
 * @returns Express middleware that sets `req.auth` on success
 */
export function createAuthMiddleware(options: AuthMiddlewareOptions): RequestHandler {
  const { provider, requiredScopes, onAuthenticated } = options;
  const metadataUrl = options.resourceMetadataUrl;
  const resourceMetadataUrl: MetadataUrlFor =
    typeof metadataUrl === "function" ? metadataUrl : (): string | undefined => metadataUrl;
  const tokenSource: AuthTokenSource = options.tokenSource ?? "bearer";
  const enforcement: AuthEnforcement = options.enforcement ?? "required";
  const scopeList = requiredScopes ? [...requiredScopes] : undefined;

  const sourceLabel = tokenSource === "bearer" ? "bearer" : `header:${tokenSource.header}`;
  logger.info(LogMessages.CONFIGURED, sourceLabel, enforcement, scopeList?.join(", ") ?? "none");

  // The standard OAuth resource-server case — delegate to the SDK to keep RFC 6750 / 9728
  // WWW-Authenticate discovery intact, then layer the onAuthenticated hook on top.
  const tokenAuth =
    tokenSource === "bearer" && enforcement === "required"
      ? createSdkBearerMiddleware(provider, scopeList, resourceMetadataUrl, onAuthenticated)
      : createGenericAuthMiddleware(provider, tokenSource, enforcement, scopeList, onAuthenticated);

  const authenticators = options.requestAuthenticators ?? [];
  let middleware = tokenAuth;
  if (authenticators.length > 0) {
    logger.info(LogMessages.AUTHENTICATORS, authenticators.map((a) => a.name).join(", "));
    middleware = withRequestAuthenticators(tokenAuth, authenticators, {
      scopeList,
      resourceMetadataUrl,
      onAuthenticated,
    });
  }
  if (options.dpop === undefined || tokenSource !== "bearer") return middleware;

  // Outermost: a request that presents a token with the DPoP scheme is decided by that
  // token and its proof, whatever else it carries.
  return withDpop(middleware, provider, options.dpop, {
    scopeList,
    resourceMetadataUrl,
    onAuthenticated,
    optional: enforcement === "optional",
  });
}

/**
 * Puts the DPoP scheme (RFC 9449 §7) in front of the other ways to authenticate.
 *
 * `Authorization: DPoP <token>` is accepted when the token is bound to a key and the
 * request carries a proof made with that key, for this request and this token. Every other
 * request continues unchanged.
 */
function withDpop(
  next: RequestHandler,
  provider: AuthProvider,
  dpop: DpopResourceOptions,
  context: {
    readonly scopeList: string[] | undefined;
    readonly resourceMetadataUrl: MetadataUrlFor;
    readonly onAuthenticated: AuthMiddlewareOptions["onAuthenticated"];
    readonly optional: boolean;
  },
): RequestHandler {
  const { scopeList, resourceMetadataUrl, onAuthenticated, optional } = context;
  const verifier = toVerifier(provider);
  const algorithms = dpop.verifier.algorithms.join(" ");

  /** RFC 9449 §7.1: a refused DPoP request is challenged in the DPoP scheme, naming the algorithms. */
  const challenge = (req: Request, error: OAuthError): string => {
    const metadata = resourceMetadataUrl(req);
    return (
      `DPoP error="${error.errorCode}", error_description="${error.message.replace(/["\\]/g, "'")}"` +
      `, algs="${algorithms}"` +
      (scopeList && scopeList.length > 0 ? `, scope="${scopeList.join(" ")}"` : "") +
      (metadata ? `, resource_metadata="${metadata}"` : "")
    );
  };

  return (req: Request, res: Response, pass: NextFunction) => {
    const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const token = extractDpopToken(authorization);
    if (!token) {
      next(req, res, pass);
      return;
    }
    // RFC 9449 §9: every answer to a DPoP request names the nonce for the next proof, so a
    // client can renew it without an extra round trip.
    sendDpopNonce(res, dpop.verifier.nonce());

    const refuse = (status: number, error: OAuthError): void => {
      if (optional) {
        pass();
        return;
      }
      logSecurityEvent(`Auth rejected: ${status}`, { method: req.method, path: req.path, statusCode: status });
      res.setHeader("WWW-Authenticate", challenge(req, error));
      res.status(status).json(error.toResponseObject());
    };

    void (async () => {
      // The token first: a request without a valid one never gets as far as its proof, so
      // only holders of a token can make this server remember proofs.
      let authInfo: AuthInfo;
      try {
        if (token.length > MAX_TOKEN_LENGTH) throw new InvalidTokenError("Invalid or expired token");
        authInfo = await verifier.verifyAccessToken(token);
        if (typeof authInfo.expiresAt !== "number" || authInfo.expiresAt < Date.now() / 1000) {
          throw new InvalidTokenError("Token has expired");
        }
      } catch (err) {
        logger.debug(LogMessages.VERIFY_ERROR, err instanceof Error ? err.message : String(err));
        refuse(HttpStatus.UNAUTHORIZED, new InvalidTokenError("Invalid or expired token"));
        return;
      }

      const boundKey = boundKeyOf(authInfo);
      if (boundKey === undefined) {
        refuse(HttpStatus.UNAUTHORIZED, new InvalidTokenError("This access token is not bound to a DPoP key"));
        return;
      }
      try {
        await dpop.verifier.verify(req.headers["dpop"], {
          method: req.method,
          url: publicRequestUrl(req, dpop.publicOrigin),
          accessToken: token,
          boundKey,
        });
      } catch (err) {
        // §9: asked for a nonce — 401 with the challenge `use_dpop_nonce` and the nonce to use.
        if (err instanceof UseDpopNonceError) sendDpopNonce(res, err.nonce);
        refuse(
          HttpStatus.UNAUTHORIZED,
          err instanceof InvalidDpopProofError || err instanceof UseDpopNonceError
            ? err
            : new InvalidDpopProofError("The DPoP proof could not be validated"),
        );
        return;
      }

      const missing = missingScopes(authInfo, scopeList);
      if (missing.length > 0) {
        refuse(HttpStatus.FORBIDDEN, new InsufficientScopeError(`Missing required scopes: ${missing.join(", ")}`));
        return;
      }

      req.auth = await applyOnAuthenticated(authInfo, onAuthenticated);
      pass();
    })();
  };
}

/**
 * The address a rejected credential is charged to — keyed as the rate limiter keys clients
 * (an IPv6 client by its network, so it cannot dodge the budget by rotating addresses).
 */
function clientAddressKey(req: Request): string {
  return req.ip ? ipKeyGenerator(req.ip) : "unknown";
}

/** Chooses the Protected Resource Metadata URL announced to a request (RFC 9728). */
type MetadataUrlFor = (req: Request) => string | undefined;

/**
 * Puts header authenticators in front of the token middleware.
 *
 * A request that carries an `Authorization: Bearer` token always takes the token path, so an
 * authenticator never gets to decide a request that presents a token. Otherwise the first
 * authenticator that recognises the request decides it; a request none of them recognises
 * continues to the token middleware and gets its regular answer.
 */
function withRequestAuthenticators(
  tokenAuth: RequestHandler,
  authenticators: readonly RequestAuthenticator[],
  context: {
    readonly scopeList: string[] | undefined;
    readonly resourceMetadataUrl: MetadataUrlFor;
    readonly onAuthenticated: AuthMiddlewareOptions["onAuthenticated"];
  },
): RequestHandler {
  const { scopeList, resourceMetadataUrl, onAuthenticated } = context;
  const failures = createFailureBudget({ max: HEADER_AUTH_MAX_FAILURES, windowMs: HEADER_AUTH_FAILURE_WINDOW_MS });

  /**
   * RFC 7235 requires a challenge on every 401; this server's standard scheme is Bearer.
   * Built like the SDK's bearer challenge, so both paths answer a client the same way.
   */
  const challenge = (req: Request, error: string, description: string): string => {
    const metadata = resourceMetadataUrl(req);
    return (
      `Bearer error="${error}", error_description="${description}"` +
      (scopeList && scopeList.length > 0 ? `, scope="${scopeList.join(" ")}"` : "") +
      (metadata ? `, resource_metadata="${metadata}"` : "")
    );
  };

  const reject = (req: Request, res: Response, status: number, error: string, message: string): void => {
    logSecurityEvent(`Auth rejected: ${status}`, { method: req.method, path: req.path, statusCode: status });
    res.setHeader("WWW-Authenticate", challenge(req, error, message));
    res.status(status).json(createJsonRpcError(JsonRpcErrorCode.INVALID_REQUEST, message));
  };

  return (req: Request, res: Response, next: NextFunction) => {
    const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    if (extractBearerToken(authorization) !== undefined) {
      tokenAuth(req, res, next);
      return;
    }

    const authenticator = authenticators.find((candidate) => candidate.matches(req.headers));
    if (!authenticator) {
      tokenAuth(req, res, next);
      return;
    }

    // Checked before the credential is verified, so a client that has used up its failure
    // budget is turned away without the credential being looked at.
    const client = clientAddressKey(req);
    const lockedForMs = failures.lockedForMs(client);
    if (lockedForMs > 0) {
      logSecurityEvent(`Auth rejected: ${HttpStatus.TOO_MANY_REQUESTS}`, {
        method: req.method,
        path: req.path,
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
      });
      res.setHeader("Retry-After", String(Math.ceil(lockedForMs / 1000)));
      res
        .status(HttpStatus.TOO_MANY_REQUESTS)
        .json(createJsonRpcError(JsonRpcErrorCode.SERVER_ERROR, TransportErrorMessage.RATE_LIMIT_EXCEEDED));
      return;
    }

    void (async () => {
      let authInfo: AuthInfo | null;
      try {
        authInfo = await authenticator.authenticate(req.headers);
      } catch (err) {
        logger.error(
          LogMessages.AUTHENTICATOR_ERROR,
          authenticator.name,
          err instanceof Error ? err.message : String(err),
        );
        res
          .status(HttpStatus.SERVICE_UNAVAILABLE)
          .json(createJsonRpcError(JsonRpcErrorCode.INTERNAL_ERROR, "Authentication is temporarily unavailable"));
        return;
      }

      if (authInfo === null) {
        failures.recordFailure(client);
        reject(req, res, HttpStatus.UNAUTHORIZED, "invalid_token", "Invalid credentials");
        return;
      }
      const missing = missingScopes(authInfo, scopeList);
      if (missing.length > 0) {
        reject(req, res, HttpStatus.FORBIDDEN, "insufficient_scope", `Missing required scopes: ${missing.join(", ")}`);
        return;
      }

      req.auth = await applyOnAuthenticated(authInfo, onAuthenticated);
      next();
    })();
  };
}

/** `required` + `bearer`: SDK bearer auth + optional `onAuthenticated` post-processing. */
function createSdkBearerMiddleware(
  provider: AuthProvider,
  scopeList: string[] | undefined,
  resourceMetadataUrl: MetadataUrlFor,
  onAuthenticated: AuthMiddlewareOptions["onAuthenticated"],
): RequestHandler {
  // The SDK middleware takes its metadata URL once, at construction — so there is one per
  // announced resource (a handful at most: the URLs come from a fixed set).
  const verifier = toBearerVerifier(provider);
  const perResource = new Map<string | undefined, RequestHandler>();
  const sdkMiddlewareFor = (metadata: string | undefined): RequestHandler => {
    let middleware = perResource.get(metadata);
    if (!middleware) {
      middleware = requireBearerAuth({
        verifier,
        ...(scopeList && scopeList.length > 0 && { requiredScopes: scopeList }),
        ...(metadata && { resourceMetadataUrl: metadata }),
      });
      perResource.set(metadata, middleware);
    }
    return middleware;
  };

  return (req: Request, res: Response, next: NextFunction) => {
    const sdkMiddleware = sdkMiddlewareFor(resourceMetadataUrl(req));
    res.on("finish", () => {
      if (res.statusCode === 401 || res.statusCode === 403) {
        logSecurityEvent(`Auth rejected: ${res.statusCode}`, {
          method: req.method,
          path: req.path,
          statusCode: res.statusCode,
        });
      }
    });

    if (!onAuthenticated) {
      sdkMiddleware(req, res, next);
      return;
    }

    // Intercept next() so the hook runs after the SDK sets req.auth.
    sdkMiddleware(req, res, (err?: unknown) => {
      const authInfo = req.auth;
      if (err || !authInfo) {
        next(err);
        return;
      }
      void (async () => {
        req.auth = await applyOnAuthenticated(authInfo, onAuthenticated);
        next();
      })();
    });
  };
}

/** Generic core for `required`+header and `optional`+(bearer|header). */
function createGenericAuthMiddleware(
  provider: AuthProvider,
  tokenSource: AuthTokenSource,
  enforcement: AuthEnforcement,
  scopeList: string[] | undefined,
  onAuthenticated: AuthMiddlewareOptions["onAuthenticated"],
): RequestHandler {
  const verifier = toBearerVerifier(provider);
  const isBearer = tokenSource === "bearer";
  const optional = enforcement === "optional";
  const headerName = tokenSource === "bearer" ? "authorization" : tokenSource.header.toLowerCase();
  const missingTokenMsg =
    tokenSource === "bearer" ? "Missing or malformed Authorization header" : `Missing ${tokenSource.header} header`;

  /**
   * RFC 9110 §15.5.2: every 401 names a way to authenticate. A token in a header of its own
   * has no registered HTTP authentication scheme, so the challenge uses one of this server's
   * own — `ApiKey`, with the header to send it in — as products with their own schemes do
   * (`AWS4-HMAC-SHA256`, for one). Only the `required` header source answers 401 here: the
   * required bearer source is the SDK's, and `optional` never refuses.
   */
  const challenge = (rejected: boolean, message: string): string => {
    const scheme = tokenSource === "bearer" ? "Bearer" : `ApiKey header="${tokenSource.header}"`;
    const separator = tokenSource === "bearer" ? " " : ", ";
    return rejected ? `${scheme}${separator}error="invalid_token", error_description="${message}"` : scheme;
  };

  return async (req: Request, res: Response, next: NextFunction) => {
    /** Reject (required) or fall through as anonymous (optional). */
    const fail = (status: number, message: string, rejected = true): void => {
      if (optional) {
        next();
        return;
      }
      logSecurityEvent(`Auth rejected: ${status}`, { method: req.method, path: req.path, statusCode: status });
      if (status === HttpStatus.UNAUTHORIZED) res.setHeader("WWW-Authenticate", challenge(rejected, message));
      res.status(status).json(createJsonRpcError(JsonRpcErrorCode.INVALID_REQUEST, message));
    };

    const raw = req.headers[headerName];
    const headerValue = typeof raw === "string" ? raw : undefined;
    const token = isBearer ? extractBearerToken(headerValue) : headerValue;

    if (!token) {
      // Nothing was presented: the challenge says what to present, not that something was wrong.
      fail(HttpStatus.UNAUTHORIZED, missingTokenMsg, false);
      return;
    }
    if (token.length > MAX_TOKEN_LENGTH) {
      fail(HttpStatus.UNAUTHORIZED, "Invalid or expired token");
      return;
    }

    let authInfo: AuthInfo;
    try {
      authInfo = await verifier.verifyAccessToken(token);
    } catch (err) {
      logger.debug(LogMessages.VERIFY_ERROR, err instanceof Error ? err.message : String(err));
      fail(HttpStatus.UNAUTHORIZED, "Invalid or expired token");
      return;
    }

    const missing = missingScopes(authInfo, scopeList);
    if (missing.length > 0) {
      fail(HttpStatus.FORBIDDEN, `Missing required scopes: ${missing.join(", ")}`);
      return;
    }

    req.auth = await applyOnAuthenticated(authInfo, onAuthenticated);
    next();
  };
}
