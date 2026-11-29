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
import { authorizationHeader } from "../auth/oauth/client-auth.js";
import { callerOf, setRetryAfter, TooManyAttemptsError, tryAgainText } from "../auth/caller.js";
import {
  boundKeyOf,
  InvalidDpopProofError,
  publicRequestUrl,
  sendDpopNonce,
  UseDpopNonceError,
  type DpopVerifier,
} from "../auth/oauth/dpop.js";
import { HttpStatus, JsonRpcErrorCode } from "../../errors/index.js";
import { TransportErrorMessage } from "../../errors/core/messages.js";
import { logger as baseLogger } from "../../logger/index.js";
import { logSecurityEvent, requestPathForLog } from "./logging.js";
import { createCredentialGuard } from "./credential-guard.js";
import { logAuditEvent } from "../../logger/audit/index.js";
import { errorMessage } from "../../utils/error-helpers.js";
import { sendJsonRpcError } from "../transport/json-rpc-response.js";
import { missingScopes } from "../../utils/scopes.js";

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
 * Lockout for header credentials (see `credential-guard.ts`): an address that presents this many
 * different wrong credentials in the window is answered with 429 until the window ends. A
 * credential that was accepted within the last day still passes; one that was just rejected is
 * answered from memory, so a client retrying a stale key is not relayed to the verifying service.
 */
const HEADER_AUTH_MAX_FAILURES = 20;
const HEADER_AUTH_FAILURE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const HEADER_AUTH_REJECTED_FOR_MS = 60 * 1000;
const HEADER_AUTH_PROVEN_FOR_MS = 24 * 60 * 60 * 1000;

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

/** Chooses the Protected Resource Metadata URL announced to a request (RFC 9728). */
type MetadataUrlFor = (req: Request) => string | undefined;

/** What every way to authenticate shares. */
interface AuthFlow {
  readonly scopeList: string[] | undefined;
  readonly resourceMetadataUrl: MetadataUrlFor;
  readonly onAuthenticated: AuthMiddlewareOptions["onAuthenticated"];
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
  return schemeToken(authHeader, /^Bearer\s+(\S+)$/i);
}

/** The token of a well-formed `Authorization` header in the scheme the pattern describes. */
function schemeToken(authHeader: string | undefined, pattern: RegExp): string | undefined {
  return authHeader ? pattern.exec(authHeader)?.[1] : undefined;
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
  return schemeToken(authHeader, /^DPoP\s+(\S+)$/i);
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
    logger.warn(LogMessages.HOOK_ERROR, errorMessage(err));
  }
  return authInfo;
}

/**
 * The last steps of every way to authenticate: the required scopes, then the hook.
 *
 * @returns Why the token falls short, or `undefined` once `req.auth` is set
 */
async function completeAuth(req: Request, authInfo: AuthInfo, flow: AuthFlow): Promise<string | undefined> {
  const missing = missingScopes(flow.scopeList ?? [], authInfo.scopes);
  if (missing.length > 0) return `Missing required scopes: ${missing.join(", ")}`;
  req.auth = await applyOnAuthenticated(authInfo, flow.onAuthenticated);
  return undefined;
}

/**
 * A challenge for a refused request (RFC 7235 requires one on every 401), built like the SDK's
 * bearer challenge so all paths answer a client the same way.
 */
function buildChallenge(
  req: Request,
  flow: AuthFlow,
  scheme: string,
  error: string,
  description: string,
  extra = "",
): string {
  const metadata = flow.resourceMetadataUrl(req);
  return (
    `${scheme} error="${error}", error_description="${description.replace(/["\\]/g, "'")}"${extra}` +
    (flow.scopeList && flow.scopeList.length > 0 ? `, scope="${flow.scopeList.join(" ")}"` : "") +
    (metadata ? `, resource_metadata="${metadata}"` : "")
  );
}

function logAuthRejection(req: Request, status: number): void {
  logSecurityEvent(`Auth rejected: ${status}`, {
    method: req.method,
    path: requestPathForLog(req),
    statusCode: status,
  });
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
  const flow: AuthFlow = { scopeList, resourceMetadataUrl, onAuthenticated };

  const sourceLabel = tokenSource === "bearer" ? "bearer" : `header:${tokenSource.header}`;
  logger.info(LogMessages.CONFIGURED, sourceLabel, enforcement, scopeList?.join(", ") ?? "none");

  // The standard OAuth resource-server case — delegate to the SDK to keep RFC 6750 / 9728
  // WWW-Authenticate discovery intact, then layer the onAuthenticated hook on top.
  const tokenAuth =
    tokenSource === "bearer" && enforcement === "required"
      ? createSdkBearerMiddleware(provider, flow)
      : createGenericAuthMiddleware(provider, tokenSource, enforcement, flow);

  const authenticators = options.requestAuthenticators ?? [];
  let middleware = tokenAuth;
  if (authenticators.length > 0) {
    logger.info(LogMessages.AUTHENTICATORS, authenticators.map((a) => a.name).join(", "));
    middleware = withRequestAuthenticators(tokenAuth, authenticators, flow);
  }
  if (options.dpop === undefined || tokenSource !== "bearer") return middleware;

  // Outermost: a request that presents a token with the DPoP scheme is decided by that
  // token and its proof, whatever else it carries.
  return withDpop(middleware, provider, options.dpop, flow, enforcement === "optional");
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
  flow: AuthFlow,
  optional: boolean,
): RequestHandler {
  const verifier = toVerifier(provider);
  // RFC 9449 §7.1: a refused DPoP request is challenged in the DPoP scheme, naming the algorithms.
  const algorithms = `, algs="${dpop.verifier.algorithms.join(" ")}"`;

  return (req: Request, res: Response, pass: NextFunction) => {
    const token = extractDpopToken(authorizationHeader(req));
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
      logAuthRejection(req, status);
      res.setHeader("WWW-Authenticate", buildChallenge(req, flow, "DPoP", error.errorCode, error.message, algorithms));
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
        logger.debug(LogMessages.VERIFY_ERROR, errorMessage(err));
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

      const shortfall = await completeAuth(req, authInfo, flow);
      if (shortfall !== undefined) {
        refuse(HttpStatus.FORBIDDEN, new InsufficientScopeError(shortfall));
        return;
      }
      pass();
    })();
  };
}

/**
 * The address a rejected credential is counted against — keyed as the rate limiter keys clients
 * (an IPv6 client by its network, so it cannot dodge the lockout by rotating addresses).
 */
function clientAddressKey(req: Request): string {
  return req.ip ? ipKeyGenerator(req.ip) : "unknown";
}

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
  flow: AuthFlow,
): RequestHandler {
  const guard = createCredentialGuard({
    maxDistinctFailures: HEADER_AUTH_MAX_FAILURES,
    windowMs: HEADER_AUTH_FAILURE_WINDOW_MS,
    rejectedForMs: HEADER_AUTH_REJECTED_FOR_MS,
    provenForMs: HEADER_AUTH_PROVEN_FOR_MS,
  });

  const reject = (req: Request, res: Response, status: number, error: string, message: string): void => {
    logAuthRejection(req, status);
    res.setHeader("WWW-Authenticate", buildChallenge(req, flow, "Bearer", error, message));
    sendJsonRpcError(res, status, JsonRpcErrorCode.INVALID_REQUEST, message);
  };

  return (req: Request, res: Response, next: NextFunction) => {
    if (extractBearerToken(authorizationHeader(req)) !== undefined) {
      tokenAuth(req, res, next);
      return;
    }

    const presented = presentedCredential(authenticators, req);
    if (!presented) {
      tokenAuth(req, res, next);
      return;
    }
    const { authenticator, credential } = presented;

    const address = clientAddressKey(req);
    const decision = guard.decide(address, credential);
    if (decision.kind === "locked") {
      logAuthRejection(req, HttpStatus.TOO_MANY_REQUESTS);
      res.setHeader("Retry-After", String(Math.ceil(decision.retryAfterMs / 1000)));
      sendJsonRpcError(
        res,
        HttpStatus.TOO_MANY_REQUESTS,
        JsonRpcErrorCode.SERVER_ERROR,
        TransportErrorMessage.RATE_LIMIT_EXCEEDED,
      );
      return;
    }
    if (decision.kind === "rejected") {
      reject(req, res, HttpStatus.UNAUTHORIZED, "invalid_token", "Invalid credentials");
      return;
    }

    void (async () => {
      let authInfo: AuthInfo | null;
      try {
        authInfo = await authenticator.authenticate(req.headers, callerOf(req));
      } catch (err) {
        if (err instanceof TooManyAttemptsError) {
          logAuthRejection(req, HttpStatus.TOO_MANY_REQUESTS);
          setRetryAfter(res, err);
          sendJsonRpcError(res, HttpStatus.TOO_MANY_REQUESTS, JsonRpcErrorCode.SERVER_ERROR, tryAgainText(err));
          return;
        }
        logger.error(LogMessages.AUTHENTICATOR_ERROR, authenticator.name, errorMessage(err));
        sendJsonRpcError(
          res,
          HttpStatus.SERVICE_UNAVAILABLE,
          JsonRpcErrorCode.INTERNAL_ERROR,
          "Authentication is temporarily unavailable",
        );
        return;
      }

      if (authInfo === null) {
        if (guard.recordRejected(address, credential)) {
          logAuditEvent({
            category: "auth",
            action: "credential_lockout",
            outcome: "denied",
            detail: {
              scheme: authenticator.name,
              address,
              differentCredentials: HEADER_AUTH_MAX_FAILURES,
              lockedForSeconds: HEADER_AUTH_FAILURE_WINDOW_MS / 1000,
            },
          });
        }
        reject(req, res, HttpStatus.UNAUTHORIZED, "invalid_token", "Invalid credentials");
        return;
      }
      guard.recordAccepted(address, credential);
      const shortfall = await completeAuth(req, authInfo, flow);
      if (shortfall !== undefined) {
        reject(req, res, HttpStatus.FORBIDDEN, "insufficient_scope", shortfall);
        return;
      }
      next();
    })();
  };
}

/** The first authenticator that finds a credential of its scheme on the request, with that credential. */
function presentedCredential(
  authenticators: readonly RequestAuthenticator[],
  req: Request,
): { readonly authenticator: RequestAuthenticator; readonly credential: string } | undefined {
  for (const authenticator of authenticators) {
    const credential = authenticator.credential(req.headers);
    if (credential !== undefined) return { authenticator, credential };
  }
  return undefined;
}

/** `required` + `bearer`: SDK bearer auth + optional `onAuthenticated` post-processing. */
function createSdkBearerMiddleware(
  provider: AuthProvider,
  { scopeList, resourceMetadataUrl, onAuthenticated }: AuthFlow,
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
        logAuthRejection(req, res.statusCode);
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
  flow: AuthFlow,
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
      logAuthRejection(req, status);
      if (status === HttpStatus.UNAUTHORIZED) res.setHeader("WWW-Authenticate", challenge(rejected, message));
      sendJsonRpcError(res, status, JsonRpcErrorCode.INVALID_REQUEST, message);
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
      logger.debug(LogMessages.VERIFY_ERROR, errorMessage(err));
      fail(HttpStatus.UNAUTHORIZED, "Invalid or expired token");
      return;
    }

    const shortfall = await completeAuth(req, authInfo, flow);
    if (shortfall !== undefined) {
      fail(HttpStatus.FORBIDDEN, shortfall);
      return;
    }
    next();
  };
}
