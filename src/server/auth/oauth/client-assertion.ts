/**
 * Client authentication with a key — `private_key_jwt` (RFC 7523 §2.2, OpenID Connect Core §9).
 *
 * Instead of a secret that both sides know, the client signs a short-lived JWT with a
 * private key only it holds and presents that as `client_assertion`. The server needs
 * nothing but the public key — nothing it stores could be used to impersonate the client.
 *
 * {@link createClientAssertionHandler} is mounted in front of the token and revocation
 * endpoints. It does two things:
 *
 * - a request **with** an assertion is authenticated here; what follows sees an ordinary
 *   request of that client ({@link assertedClientOf} tells that the key was proven);
 * - a request **without** one is turned away when it claims to come from a client that has
 *   nothing but a key — such a client cannot be used by naming its `client_id` alone.
 *
 * What is checked on an assertion (RFC 7523 §3, tightened as its revision does):
 * `iss` = `sub` = the client id; `aud` is this server's issuer identifier and nothing else;
 * `exp` is present and near; `jti` is present and was not used before; the signature is
 * made with an asymmetric algorithm and verifies with one of the client's keys.
 *
 * @module server/auth/oauth/client-assertion
 */

import type { NextFunction, Request, RequestHandler, Response } from "express";
import { decodeJwt, decodeProtectedHeader, errors as joseErrors, importJWK, jwtVerify } from "jose";
import {
  InvalidClientError,
  InvalidRequestError,
  OAuthError,
  ServerError,
  TemporarilyUnavailableError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { logger as baseLogger } from "../../../logger/index.js";
import { logAuditEvent } from "../../../logger/audit/index.js";
import { stripTrailingSlashes } from "../../../utils/string-helpers.js";
import { parseBasicAuth, sendClientAuthError, unverifiedRef } from "./client-auth.js";
import type { PublicJwk } from "./client-keys.js";
import { authorizationResponseIssuer } from "./http.js";
import { ASYMMETRIC_ALGORITHMS } from "./oidc-client.js";
import { ReplayCache } from "./replay-cache.js";

const logger = baseLogger.child({ component: "oauth-client-assertion" });

// ============================================================================
// Constants
// ============================================================================

/** The one `client_assertion_type` there is for JWTs (RFC 7523 §2.2). */
export const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/** Signature algorithms accepted on a client assertion — announced in the server metadata. */
export const CLIENT_ASSERTION_ALGORITHMS: readonly string[] = ASYMMETRIC_ALGORITHMS;

/** Longest assertion looked at. A signed JWT with a handful of claims is well below this. */
const MAX_ASSERTION_LENGTH = 8 * 1024;
const MAX_CLIENT_ID_LENGTH = 2048;
const MAX_JTI_LENGTH = 256;

/**
 * Longest lifetime an assertion may claim. It is made for one request; clients set seconds
 * to a few minutes. A longer one would be a credential that stays usable if it leaks unused.
 */
const MAX_ASSERTION_LIFETIME_SECONDS = 10 * 60;
/** Clock difference tolerated between this server and a client, in seconds. */
const CLOCK_TOLERANCE_SECONDS = 60;

/** How many of a client's keys are tried on one assertion. */
const MAX_KEYS_TRIED = 8;
const DEFAULT_MAX_REMEMBERED_ASSERTIONS = 10_000;

// ============================================================================
// Types
// ============================================================================

/** A client that can authenticate with a key. */
export interface KeyedClient {
  /**
   * The client's public keys. With `refresh`, as the client publishes them right now where
   * that can be looked up — asked for when an assertion verifies with none of the keys known
   * so far, which is what a client looks like that has just replaced its key.
   */
  readonly keys: (options?: { readonly refresh?: boolean }) => Promise<readonly PublicJwk[]>;
  /**
   * Whether the key is the only way this client authenticates — a request in its name that
   * does not prove the key is then refused.
   */
  readonly required: boolean;
}

/** Finds the keys of a client, or `undefined` for a client that has none. */
export type LookupKeyedClient = (clientId: string) => Promise<KeyedClient | undefined>;

/** Dependencies of {@link createClientAssertionHandler}. */
export interface ClientAssertionDeps {
  readonly lookup: LookupKeyedClient;
  /**
   * This server's issuer identifier, for when the HTTP layer does not announce one on the
   * response (see `OAUTH_ISSUER_LOCAL`) — the value an assertion has to name as audience.
   */
  readonly issuer: string;
  /** How many used assertions are remembered at once. @default 10000 */
  readonly maxRememberedAssertions?: number | undefined;
}

// ============================================================================
// Authenticated Requests
// ============================================================================

/** Requests whose client proved its key, with the client id it proved. */
const authenticated = new WeakMap<Request, string>();

/**
 * The client that authenticated this request with its key, or `undefined` when the request
 * carried no (valid) client assertion.
 */
export function assertedClientOf(req: Request): string | undefined {
  return authenticated.get(req);
}

// ============================================================================
// Verification
// ============================================================================

/** Whether a key can have made a signature with this algorithm. */
function keyFits(jwk: PublicJwk, alg: string): boolean {
  if (jwk["alg"] !== undefined && jwk["alg"] !== alg) return false;
  if (alg.startsWith("RS") || alg.startsWith("PS")) return jwk["kty"] === "RSA";
  if (alg === "EdDSA") return jwk["kty"] === "OKP";
  const curve = { ES256: "P-256", ES384: "P-384", ES512: "P-521" }[alg];
  return curve !== undefined && jwk["kty"] === "EC" && jwk["crv"] === curve;
}

/** The keys an assertion can have been signed with: by `kid` when it names one, then by algorithm. */
function candidateKeys(keys: readonly PublicJwk[], alg: string, kid: string | undefined): PublicJwk[] {
  const fitting = keys.filter((key) => keyFits(key, alg));
  if (kid === undefined) return fitting.slice(0, MAX_KEYS_TRIED);
  const named = fitting.filter((key) => key["kid"] === kid);
  // A key set without key ids is still usable by a client that sends one.
  return (named.length > 0 ? named : fitting.filter((key) => key["kid"] === undefined)).slice(0, MAX_KEYS_TRIED);
}

/** The issuer identifier as a client may write it: with or without the trailing slash. */
function issuerSpellings(issuer: string): string[] {
  const bare = stripTrailingSlashes(issuer);
  return [...new Set([issuer, bare, `${bare}/`])];
}

/** The claims of an assertion whose signature was verified. */
type AssertionClaims = Awaited<ReturnType<typeof jwtVerify>>["payload"];

/** What a client assertion, unverified, says about itself. */
interface AssertionClaim {
  readonly clientId: string;
  readonly alg: string;
  readonly kid: string | undefined;
}

/** Reads who an assertion claims to be from. Nothing here is trusted yet. */
function readClaim(assertion: string): AssertionClaim {
  let alg: unknown;
  let kid: unknown;
  let iss: unknown;
  let sub: unknown;
  try {
    ({ alg, kid } = decodeProtectedHeader(assertion));
    ({ iss, sub } = decodeJwt(assertion));
  } catch {
    throw new InvalidClientError("client_assertion is not a signed JWT");
  }
  if (typeof alg !== "string" || !CLIENT_ASSERTION_ALGORITHMS.includes(alg)) {
    throw new InvalidClientError("client_assertion is signed with an algorithm this server does not accept");
  }
  if (typeof sub !== "string" || sub === "" || sub.length > MAX_CLIENT_ID_LENGTH || iss !== sub) {
    throw new InvalidClientError("client_assertion must name the client_id as both iss and sub");
  }
  return { clientId: sub, alg, kid: typeof kid === "string" ? kid : undefined };
}

// ============================================================================
// Handler
// ============================================================================

/** The `client_id`s a request without an assertion claims to come from. */
function claimedClientIds(req: Request, body: Record<string, unknown>): string[] {
  const ids = new Set<string>();
  if (typeof body["client_id"] === "string") ids.add(body["client_id"]);
  try {
    const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const basic = parseBasicAuth(authorization);
    if (basic) {
      ids.add(basic.primary.clientId);
      if (basic.literal) ids.add(basic.literal.clientId);
    }
  } catch {
    // Malformed Basic credentials are answered by whoever authenticates the request.
  }
  return [...ids].filter((id) => id !== "" && id.length <= MAX_CLIENT_ID_LENGTH);
}

/**
 * Creates the Express handler that authenticates clients by `private_key_jwt`.
 *
 * Mount it on `POST /token` and `POST /revoke`, behind a urlencoded body parser and in front
 * of everything else that reads client credentials.
 *
 * @param deps - Where clients' keys come from, and this server's issuer identifier
 * @returns Express request handler
 */
export function createClientAssertionHandler(deps: ClientAssertionDeps): RequestHandler {
  const { lookup } = deps;
  const used = new ReplayCache(deps.maxRememberedAssertions ?? DEFAULT_MAX_REMEMBERED_ASSERTIONS);

  async function authenticate(req: Request, res: Response, body: Record<string, unknown>): Promise<string> {
    const assertion = body["client_assertion"];
    if (body["client_assertion_type"] !== CLIENT_ASSERTION_TYPE) {
      throw new InvalidClientError(`client_assertion_type must be ${CLIENT_ASSERTION_TYPE}`);
    }
    if (typeof assertion !== "string" || assertion === "" || assertion.length > MAX_ASSERTION_LENGTH) {
      throw new InvalidClientError("client_assertion is missing or too long");
    }
    // RFC 6749 §2.3: a client must not use more than one authentication method per request.
    if (req.headers.authorization !== undefined || body["client_secret"] !== undefined) {
      throw new InvalidRequestError("Use either a client assertion or a client secret, not both");
    }

    const claim = readClaim(assertion);
    // RFC 7521 §4.2: a client_id next to the assertion has to name the same client.
    if (body["client_id"] !== undefined && body["client_id"] !== claim.clientId) {
      throw new InvalidClientError("client_id does not match the client assertion");
    }

    // One answer for "no such client", "no such key" and "wrong signature": until the key is
    // proven, the caller is told nothing about which clients exist here.
    const refused = new InvalidClientError("Client authentication failed");
    const client = await lookup(claim.clientId);
    if (!client) throw refused;

    const issuer = authorizationResponseIssuer(res) ?? deps.issuer;
    /** The assertion's claims when one of `keys` made its signature, `undefined` when none did. */
    const verifiedBy = async (keys: readonly PublicJwk[]): Promise<AssertionClaims | undefined> => {
      for (const jwk of candidateKeys(keys, claim.alg, claim.kid)) {
        try {
          const key = await importJWK(jwk, claim.alg);
          const { payload } = await jwtVerify(assertion, key, {
            algorithms: [claim.alg],
            issuer: claim.clientId,
            subject: claim.clientId,
            audience: issuerSpellings(issuer),
            clockTolerance: CLOCK_TOLERANCE_SECONDS,
            requiredClaims: ["exp", "jti"],
          });
          return payload;
        } catch (error) {
          // A signature that does not verify with this key may verify with the next one.
          if (error instanceof joseErrors.JWSSignatureVerificationFailed) continue;
          // The signature was good — the client proved its key — and a claim is wrong: say which.
          if (error instanceof joseErrors.JWTExpired) throw new InvalidClientError("client_assertion has expired");
          if (error instanceof joseErrors.JWTClaimValidationFailed) {
            throw new InvalidClientError(
              error.claim === "aud"
                ? `client_assertion must name this server's issuer (${issuer}) as its audience`
                : `client_assertion has an unacceptable "${error.claim}" claim`,
            );
          }
          throw refused;
        }
      }
      return undefined;
    };

    const known = await client.keys();
    let claims = await verifiedBy(known);
    if (!claims) {
      // None of the keys known so far: the client may have replaced its key since they were
      // read. Look once more — only at keys that have not been tried yet.
      const tried = new Set(known.map((jwk) => JSON.stringify(jwk)));
      const current = await client.keys({ refresh: true });
      claims = await verifiedBy(current.filter((jwk) => !tried.has(JSON.stringify(jwk))));
    }
    if (!claims) throw refused;

    // The revision of RFC 7523 requires the issuer identifier to be the *only* audience: an
    // assertion that also names somebody else could have been made for — and by request of —
    // that somebody.
    if (Array.isArray(claims.aud) && claims.aud.length !== 1) {
      throw new InvalidClientError("client_assertion must name this server's issuer as its only audience");
    }
    const now = Math.floor(Date.now() / 1000);
    const { exp, jti } = claims;
    if (typeof exp !== "number" || exp - now > MAX_ASSERTION_LIFETIME_SECONDS + CLOCK_TOLERANCE_SECONDS) {
      throw new InvalidClientError(
        `client_assertion must expire within ${MAX_ASSERTION_LIFETIME_SECONDS / 60} minutes of being made`,
      );
    }
    if (typeof jti !== "string" || jti === "" || jti.length > MAX_JTI_LENGTH) {
      throw new InvalidClientError('client_assertion has an unacceptable "jti" claim');
    }
    // Single use: remembered until it could no longer be presented anyway.
    const use = used.claim(`${claim.clientId}\n${jti}`, (exp + CLOCK_TOLERANCE_SECONDS) * 1000);
    if (use === "replayed") throw new InvalidClientError("client_assertion was already used");
    if (use !== "fresh") throw new TemporarilyUnavailableError("Client assertions cannot be accepted right now");
    return claim.clientId;
  }

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const presented = body["client_assertion"] !== undefined || body["client_assertion_type"] !== undefined;
    let clientId: string | undefined;

    try {
      if (!presented) {
        for (const id of claimedClientIds(req, body)) {
          if ((await lookup(id))?.required === true) {
            clientId = id;
            throw new InvalidClientError("This client authenticates with a client assertion (private_key_jwt)");
          }
        }
        next();
        return;
      }

      clientId = await authenticate(req, res, body);
      const { client_assertion: _assertion, client_assertion_type: _type, ...rest } = body;
      req.body = { ...rest, client_id: clientId };
      authenticated.set(req, clientId);
      logger.debug("Client %s authenticated with private_key_jwt", clientId);
    } catch (error) {
      const oauthError =
        error instanceof OAuthError ? error : new ServerError("The authorization server encountered an error");
      if (!(error instanceof OAuthError)) {
        logger.error("Client assertion check failed: %s", error instanceof Error ? error.message : String(error));
      }
      // Only a client that is known to hold a key is named; a claimed id stays a digest.
      const claimed =
        clientId ?? (typeof body["client_id"] === "string" ? unverifiedRef(body["client_id"]) : undefined);
      logAuditEvent({
        category: "auth",
        action: "client_assertion",
        outcome: oauthError instanceof ServerError ? "failure" : "denied",
        detail: { ...(claimed !== undefined && { client: claimed }), error: oauthError.errorCode },
      });
      sendClientAuthError(res, oauthError);
      return;
    }
    next();
  };
}
