/**
 * DPoP — Demonstrating Proof of Possession (RFC 9449).
 *
 * A bearer token works for whoever holds it. A DPoP-bound token works only together with a
 * proof that its presenter holds a private key: the client creates a key pair, signs a
 * small JWT (the *proof*) for every request, and the token it is issued is bound to that
 * key. A token that leaks — from a log, a proxy, a compromised machine in between — is
 * worthless without the key, which never leaves the client.
 *
 * DPoP is the client's choice. A request without a `DPoP` header is served exactly as
 * before; one with a header is held to it:
 *
 * - **Token endpoint** — {@link createDpopTokenHandler} validates the proof and makes the
 *   key known to whatever issues the tokens ({@link currentDpopKey}); they are issued bound
 *   to it, with `token_type: "DPoP"`.
 * - **Protected resources** — the auth middleware accepts `Authorization: DPoP <token>`
 *   with a proof for that very request and token, and refuses a bound token that is
 *   presented as a plain bearer token.
 *
 * Every proof has to carry a nonce this server handed out (§8 at the token endpoint, §9 at
 * the protected resources): a proof cannot be made ahead of time, and its freshness does not
 * rest on the client's clock alone. A client that sends none — or one that has expired — is
 * answered with `use_dpop_nonce` and the nonce to use, and every answer to a request with a
 * proof carries the current one in `DPoP-Nonce`. A proof is accepted once.
 *
 * @module server/auth/oauth/dpop
 */

import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { calculateJwkThumbprint, EmbeddedJWK, jwtVerify } from "jose";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { logAuditEvent } from "../../../logger/audit/index.js";
import { noStore } from "./client-auth.js";
import { isLocalHost } from "../../../utils/string-helpers.js";
import { authorizationResponseIssuer } from "./http.js";
import { ASYMMETRIC_ALGORITHMS, sha256Base64Url, CLOCK_TOLERANCE_SECONDS } from "./oidc-client.js";
import { ReplayCache } from "./replay-cache.js";
import { errorMessage } from "../../../utils/error-helpers.js";

// ============================================================================
// Constants
// ============================================================================

/** Signature algorithms accepted on a DPoP proof — announced as `dpop_signing_alg_values_supported`. */
export const DPOP_ALGORITHMS: readonly string[] = ASYMMETRIC_ALGORITHMS;

/** `typ` of a DPoP proof (RFC 9449 §4.2). */
const PROOF_TYPE = "dpop+jwt";

/**
 * How long a nonce this server hands out is accepted. A proof has to carry one, so this is
 * also the longest time a proof can be used after it was made.
 */
const NONCE_LIFETIME_SECONDS = 5 * 60;

/**
 * How old a proof may say it is (`iat`), and how far ahead of this server's clock. The nonce
 * vouches for freshness; `iat` only has to be plausible — within the nonce's lifetime of
 * the client's own clock, which may well differ from this server's.
 */
const MAX_PROOF_AGE_SECONDS = NONCE_LIFETIME_SECONDS;

/** Response header that carries the nonce to put into the next proof (RFC 9449 §8.1). */
export const DPOP_NONCE_HEADER = "DPoP-Nonce";

/** Longest proof looked at; one with an RSA-4096 key in its header is about 1.5 kB. */
const MAX_PROOF_LENGTH = 8 * 1024;
const MAX_JTI_LENGTH = 256;
const DEFAULT_MAX_REMEMBERED_PROOFS = 50_000;

/** Shape of a JWK SHA-256 thumbprint (RFC 7638), as carried in `cnf.jkt` and `dpop_jkt`. */
const THUMBPRINT = /^[A-Za-z0-9_-]{43}$/;

// ============================================================================
// Errors
// ============================================================================

/** The DPoP proof of a request is missing, malformed, or not made for this request (RFC 9449 §5, §7.1). */
export class InvalidDpopProofError extends OAuthError {
  static override errorCode = "invalid_dpop_proof";
}

/**
 * The proof carries no nonce, or one this server no longer accepts (RFC 9449 §8, §9). The
 * client is to make a new proof with {@link nonce} — answered at the token endpoint with 400,
 * at a protected resource with 401, and with the nonce in `DPoP-Nonce` either way.
 */
export class UseDpopNonceError extends OAuthError {
  static override errorCode = "use_dpop_nonce";

  constructor(
    message: string,
    /** The nonce the client has to use. */
    readonly nonce: string,
  ) {
    super(message);
  }
}

// ============================================================================
// Bound Tokens
// ============================================================================

/**
 * {@link AuthInfo} of a token that is bound to a key. `cnf.jkt` is the confirmation member
 * RFC 9449 §6 defines: the SHA-256 thumbprint of the key the token may be used with.
 *
 * A token verifier of your own that validates DPoP-bound tokens (JWTs carrying `cnf`, or an
 * introspection answer) returns this, and the auth middleware enforces the binding.
 */
export interface SenderConstrainedAuthInfo extends AuthInfo {
  readonly cnf?: { readonly jkt?: string | undefined } | undefined;
}

/** The thumbprint of the key a verified token is bound to, or `undefined` for a bearer token. */
export function boundKeyOf(authInfo: AuthInfo): string | undefined {
  const jkt = (authInfo as SenderConstrainedAuthInfo).cnf?.jkt;
  return typeof jkt === "string" && jkt !== "" ? jkt : undefined;
}

/** Whether a value has the shape of a key thumbprint (for `dpop_jkt`). */
export function isKeyThumbprint(value: unknown): value is string {
  return typeof value === "string" && THUMBPRINT.test(value);
}

// ============================================================================
// Proof Verification (RFC 9449 §4.3)
// ============================================================================

/** The request a DPoP proof came with. */
export interface DpopProofContext {
  /** HTTP method of the request. */
  readonly method: string;
  /** URL of the request as clients address it — this server's public URL, without query. */
  readonly url: string;
  /** The access token presented alongside: the proof has to be made for it (`ath`). */
  readonly accessToken?: string | undefined;
  /** Thumbprint of the key that token is bound to: the proof has to be made with it. */
  readonly boundKey?: string | undefined;
}

/** Validates DPoP proofs. */
export interface DpopVerifier {
  /** Signature algorithms accepted on a proof. */
  readonly algorithms: readonly string[];
  /**
   * A nonce for the client's next proof — sent in `DPoP-Nonce` with every answer to a
   * request that carried a proof (RFC 9449 §8.1, §9).
   */
  nonce(): string;
  /**
   * Validates the proof of a request.
   *
   * @param proof - The value(s) of the request's `DPoP` header
   * @param context - What the proof has to be made for
   * @returns The SHA-256 thumbprint of the key the proof was made with
   * @throws {UseDpopNonceError} when the proof is valid but carries no nonce this server
   *   accepts — the client is to try again with the one the error carries
   * @throws {InvalidDpopProofError} when there is not exactly one valid, unused proof for
   *   this request
   */
  verify(proof: string | readonly string[] | undefined, context: DpopProofContext): Promise<string>;
}

/** Options of {@link createDpopVerifier}. */
export interface DpopVerifierOptions {
  /** How many used proofs are remembered at once, for proofs with a token and without each. @default 50000 */
  readonly maxRememberedProofs?: number | undefined;
}

/**
 * Whether the URL a proof was made for (`htu`) is the URL the request was made to. Query
 * and fragment do not count (§4.3); the two spellings of the local machine are one host.
 */
function sameEndpoint(htu: unknown, expected: string): boolean {
  if (typeof htu !== "string") return false;
  let claimed: URL;
  let actual: URL;
  try {
    claimed = new URL(htu);
    actual = new URL(expected);
  } catch {
    return false;
  }
  if (claimed.protocol !== actual.protocol || claimed.pathname !== actual.pathname) return false;
  if (claimed.host === actual.host) return true;
  return claimed.port === actual.port && isLocalHost(claimed.hostname) && isLocalHost(actual.hostname);
}

/**
 * Nonces that need no memory: the moment one was made, and a MAC over it with a key of this
 * process. Whether a nonce is this server's, and how old it is, can be told from the nonce
 * alone. A restart makes the ones handed out before unusable — the client is simply given a
 * new one.
 */
function createNonces(): { issue(now?: number): string; issuedAt(nonce: unknown, now?: number): number | undefined } {
  const key = crypto.randomBytes(32);
  const mac = (issued: string): string => crypto.createHmac("sha256", key).update(issued).digest("base64url");

  return {
    issue(now = Date.now()): string {
      const issued = Math.floor(now / 1000).toString(36);
      return `${issued}.${mac(issued)}`;
    },

    /** When a nonce this server made was issued (seconds), or `undefined` for any other value or an expired one. */
    issuedAt(nonce: unknown, now = Date.now()): number | undefined {
      if (typeof nonce !== "string" || nonce.length > 64) return undefined;
      const [issued, presented, ...rest] = nonce.split(".");
      if (issued === undefined || presented === undefined || rest.length > 0 || !/^[0-9a-z]{1,10}$/.test(issued)) {
        return undefined;
      }
      const expected = Buffer.from(mac(issued));
      const given = Buffer.from(presented);
      if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return undefined;
      const seconds = parseInt(issued, 36);
      const age = Math.floor(now / 1000) - seconds;
      return age >= -CLOCK_TOLERANCE_SECONDS && age <= NONCE_LIFETIME_SECONDS ? seconds : undefined;
    },
  };
}

/**
 * Creates a {@link DpopVerifier}. One verifier serves the token endpoint and the protected
 * resources of a server, and its nonces are good at both.
 *
 * Used proofs are remembered apart: anyone can present a proof to the token endpoint, made with a
 * key of their own, while only the holder of a token gets that far at a resource. So proofs
 * without a token cannot use up the memory for those with one. A proof names its URL and token,
 * so it could not be replayed from one side to the other anyway.
 */
export function createDpopVerifier(options: DpopVerifierOptions = {}): DpopVerifier {
  const maxRemembered = options.maxRememberedProofs ?? DEFAULT_MAX_REMEMBERED_PROOFS;
  const usedWithToken = new ReplayCache(maxRemembered);
  const usedWithoutToken = new ReplayCache(maxRemembered);
  const nonces = createNonces();

  return {
    algorithms: DPOP_ALGORITHMS,

    nonce: () => nonces.issue(),

    async verify(proof, context): Promise<string> {
      // §4.3 (1): exactly one DPoP header. Node joins repeated headers with ", ".
      if (typeof proof !== "string" || proof === "" || proof.includes(",") || proof.length > MAX_PROOF_LENGTH) {
        throw new InvalidDpopProofError("The request must carry exactly one DPoP proof");
      }

      let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
      let jwk: Parameters<typeof calculateJwkThumbprint>[0];
      try {
        // §4.3 (2–7): a JWT of type dpop+jwt, signed with an asymmetric algorithm by the
        // public key in its own header, made a moment ago.
        const verified = await jwtVerify(proof, EmbeddedJWK, {
          typ: PROOF_TYPE,
          algorithms: [...DPOP_ALGORITHMS],
          maxTokenAge: MAX_PROOF_AGE_SECONDS,
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
          requiredClaims: ["jti", "htm", "htu", "iat"],
        });
        payload = verified.payload;
        jwk = verified.protectedHeader.jwk as Parameters<typeof calculateJwkThumbprint>[0];
      } catch (error) {
        throw new InvalidDpopProofError(`The DPoP proof is not valid: ${errorMessage(error, "unreadable")}`);
      }

      // §4.3 (8, 9): made for this method and this URL.
      if (payload["htm"] !== context.method) {
        throw new InvalidDpopProofError("The DPoP proof was made for another HTTP method");
      }
      if (!sameEndpoint(payload["htu"], context.url)) {
        throw new InvalidDpopProofError(`The DPoP proof was made for another URL than ${context.url}`);
      }
      // §4.3 (12): made for this access token.
      if (context.accessToken !== undefined && payload["ath"] !== sha256Base64Url(context.accessToken)) {
        throw new InvalidDpopProofError("The DPoP proof was not made for this access token");
      }

      const jkt = await calculateJwkThumbprint(jwk, "sha256");
      // §7.1: made with the key the token is bound to.
      if (context.boundKey !== undefined && context.boundKey !== jkt) {
        throw new InvalidDpopProofError("The DPoP proof was not made with the key this token is bound to");
      }

      // §8, §9: made with a nonce this server handed out, a moment ago. Asked for only now —
      // a proof that is wrong in any other way would not become right with a nonce.
      const nonceIssuedAt = nonces.issuedAt(payload["nonce"]);
      if (nonceIssuedAt === undefined) {
        throw new UseDpopNonceError(
          payload["nonce"] === undefined
            ? "The DPoP proof has to carry the nonce this server provides"
            : "The nonce of the DPoP proof is not one this server accepts (any more)",
          nonces.issue(),
        );
      }

      // §11.1: used once. Remembered only now that everything else holds, and for as long
      // as the proof could be accepted — which its nonce bounds.
      const { jti, iat } = payload;
      if (typeof jti !== "string" || jti === "" || jti.length > MAX_JTI_LENGTH || typeof iat !== "number") {
        throw new InvalidDpopProofError('The DPoP proof has an unacceptable "jti" claim');
      }
      const acceptedUntil =
        Math.max(nonceIssuedAt + NONCE_LIFETIME_SECONDS, iat + MAX_PROOF_AGE_SECONDS) * 1000 +
        CLOCK_TOLERANCE_SECONDS * 1000;
      const used = context.accessToken === undefined ? usedWithoutToken : usedWithToken;
      const use = used.claim(`${jkt}\n${jti}`, acceptedUntil);
      if (use === "replayed") throw new InvalidDpopProofError("The DPoP proof was already used");
      // No room to remember it: a replay could not be told from the original any more.
      if (use !== "fresh") throw new InvalidDpopProofError("DPoP proofs cannot be accepted right now");
      return jkt;
    },
  };
}

// ============================================================================
// Token Endpoint
// ============================================================================

/** The key the client of the token request being handled proved to hold. */
const proofKey = new AsyncLocalStorage<string>();

/**
 * Thumbprint of the key the client of the current token request proved to hold with a DPoP
 * proof — the key to bind the tokens to — or `undefined` when it sent none.
 *
 * Read by whatever issues tokens. The SDK's token handler passes neither the request nor
 * its headers on to the provider, so the validated key travels with the request's
 * asynchronous context instead.
 */
export function currentDpopKey(): string | undefined {
  return proofKey.getStore();
}

/** The URL a request was made to, as clients address this server. */
export function publicRequestUrl(req: Request, origin: string): string {
  return `${new URL(origin).origin}${req.originalUrl.split("?")[0] ?? ""}`;
}

/**
 * Gives the client the nonce for its next proof (`DPoP-Nonce`, RFC 9449 §8.1) — readable by
 * a browser client too, which only sees the response headers it is allowed to.
 */
export function sendDpopNonce(res: Response, nonce: string): void {
  res.setHeader(DPOP_NONCE_HEADER, nonce);
  const exposed = res.getHeader("Access-Control-Expose-Headers");
  const listed = (Array.isArray(exposed) ? exposed.join(",") : String(exposed ?? "")).toLowerCase();
  if (!listed.split(",").some((name) => name.trim() === DPOP_NONCE_HEADER.toLowerCase())) {
    res.append("Access-Control-Expose-Headers", DPOP_NONCE_HEADER);
  }
}

/**
 * Creates the Express handler that validates the DPoP proof of a token request.
 *
 * Mount it on `POST /token` in front of everything that issues tokens. A request without a
 * `DPoP` header passes through untouched. One with a proof gets the nonce for the next
 * proof with the answer, whatever the answer is.
 *
 * @param verifier - The server's DPoP verifier
 * @param issuer - This server's issuer identifier, for when the HTTP layer does not announce
 *   one on the response (see `OAUTH_ISSUER_LOCAL`)
 */
export function createDpopTokenHandler(verifier: DpopVerifier, issuer: string): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const header = req.headers["dpop"];
    if (header === undefined) {
      next();
      return;
    }

    const url = publicRequestUrl(req, authorizationResponseIssuer(res) ?? issuer);
    verifier.verify(header, { method: req.method, url }).then(
      (jkt) => {
        sendDpopNonce(res, verifier.nonce());
        proofKey.run(jkt, next);
      },
      (error: unknown) => {
        const oauthError =
          error instanceof OAuthError ? error : new InvalidDpopProofError("The DPoP proof could not be validated");
        // §8: being asked for a nonce is part of the protocol, not a refusal worth recording.
        if (!(oauthError instanceof UseDpopNonceError)) {
          logAuditEvent({
            category: "auth",
            action: "dpop_proof",
            outcome: "denied",
            detail: { endpoint: "token", error: oauthError.errorCode },
          });
        }
        sendDpopNonce(res, oauthError instanceof UseDpopNonceError ? oauthError.nonce : verifier.nonce());
        noStore(res);
        res.status(400).json(oauthError.toResponseObject());
      },
    );
  };
}
