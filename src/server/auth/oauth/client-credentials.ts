/**
 * OAuth 2.1 `client_credentials` grant (RFC 6749 §4.4, OAuth 2.1 §4.2).
 *
 * The non-interactive way to obtain an access token: a machine client authenticates at the
 * token endpoint with its own credentials — no browser, no user. This is also what the MCP
 * `io.modelcontextprotocol/oauth-client-credentials` extension builds on.
 *
 * The SDK's token handler deliberately implements only `authorization_code` and
 * `refresh_token`, so {@link createClientCredentialsHandler} is mounted in front of it: it
 * answers `grant_type=client_credentials` itself and passes every other request through.
 * {@link createClientCredentialsRevocationHandler} does the same in front of the SDK's
 * revocation handler, which only knows clients of the authorization-code flow — without it
 * a machine client could never revoke a token it was issued (RFC 7009).
 *
 * Two kinds of clients are supported:
 * - **Pre-registered clients** ({@link RegisteredClient}) — the framework verifies the
 *   secret (constant time) or the key (`private_key_jwt`, see `./client-assertion.ts`) and
 *   hands the authenticated client to the consumer, which only decides which principal it
 *   acts as.
 * - **Externally verified clients** — for any other `client_id` the consumer receives the
 *   presented secret and verifies it against its own source of truth (e.g. an API key of a
 *   downstream service).
 *
 * @module server/auth/oauth/client-credentials
 */

import crypto from "node:crypto";
import type { Request, Response, NextFunction, RequestHandler } from "express";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  InvalidClientError,
  InvalidRequestError,
  InvalidTargetError,
  OAuthError,
  ServerError,
  UnauthorizedClientError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { logger as baseLogger } from "../../../logger/index.js";
import { logAuditEvent } from "../../../logger/audit/index.js";
import { assertedClientOf } from "./client-assertion.js";
import { parseBasicAuth, sendClientAuthError, unverifiedRef, type BasicCredentials } from "./client-auth.js";
import type { PublicJwk } from "./client-keys.js";
import { currentDpopKey } from "./dpop.js";
import type { TokenStore } from "./token-store.js";

const logger = baseLogger.child({ component: "oauth-client-credentials" });

// ============================================================================
// Constants
// ============================================================================

/** Minimum length of a pre-registered client secret. Shorter secrets are refused at config time. */
export const MIN_CLIENT_SECRET_LENGTH = 32;

/** Upper bound for a presented `client_id` / `client_secret` — rejected before any lookup. */
const MAX_CREDENTIAL_LENGTH = 1024;

// ============================================================================
// Public Types
// ============================================================================

/**
 * A confidential client registered in the server's own configuration. It authenticates with
 * a secret, with a key, or — when both are configured — with either.
 */
export interface RegisteredClient {
  /** The `client_id`. */
  readonly id: string;
  /** The `client_secret` (at least {@link MIN_CLIENT_SECRET_LENGTH} characters). */
  readonly secret?: string | undefined;
  /**
   * The client's public key(s), for authentication with a signed assertion
   * (`private_key_jwt`). The private key stays with the client; see `parsePublicKeys`.
   */
  readonly publicKeys?: readonly PublicJwk[] | undefined;
  /**
   * Upper bound for the scopes this client can obtain. The framework intersects it with the
   * scopes of the principal the consumer resolves. Omit for "everything the principal has".
   */
  readonly scopes?: readonly string[] | undefined;
  /** Free-form description, for logs and audit entries. */
  readonly description?: string | undefined;
}

/** A `client_credentials` request whose client the consumer is asked to resolve. */
export interface ClientCredentialsRequest {
  /** The presented `client_id`. */
  readonly clientId: string;
  /**
   * The presented `client_secret`. Present only for clients that are **not** pre-registered —
   * the consumer must verify it. Never log this value.
   */
  readonly clientSecret?: string | undefined;
  /** The pre-registered client, when the framework has already verified its secret or key. */
  readonly registered?: Pick<RegisteredClient, "id" | "scopes" | "description"> | undefined;
  /** Scopes requested via the `scope` parameter (may be empty). */
  readonly scopes: readonly string[];
  /** RFC 8707 resource the token is requested for, already validated against this server. */
  readonly resource?: URL | undefined;
  /**
   * What the client is asking for: a `token`, or the `revocation` of one it holds. For a
   * revocation only the answer "is this client who it says it is" matters — the principal
   * returned is not used, and nothing is issued.
   */
  readonly purpose: "token" | "revocation";
}

/** Configuration of the `client_credentials` grant. */
export interface ClientCredentialsConfig {
  /** Pre-registered confidential clients, typically from the `[auth.clients]` config section. */
  readonly clients?: readonly RegisteredClient[] | undefined;
  /**
   * Resolves the principal a machine client acts as.
   *
   * Return {@link AuthInfo} describing the principal (`scopes` = the scopes it is entitled
   * to), or `null` to reject the client. Throwing is treated as a server error.
   */
  readonly authenticate: (request: ClientCredentialsRequest) => Promise<AuthInfo | null>;
}

/** Dependencies of {@link createClientCredentialsHandler}. */
export interface ClientCredentialsHandlerDeps {
  readonly config: ClientCredentialsConfig;
  readonly tokenStore: TokenStore;
  /** Whether `resource` identifies this server (RFC 8707). */
  readonly isOwnResource: (resource: URL) => boolean;
}

/** Dependencies of {@link createClientCredentialsRevocationHandler}. */
export interface ClientCredentialsRevocationDeps {
  readonly config: ClientCredentialsConfig;
  readonly tokenStore: TokenStore;
  /**
   * Whether a `client_id` belongs to a client of the authorization-code flow (registered
   * dynamically, or identified by URL). Those are the SDK revocation handler's to
   * authenticate; the request is passed on to it.
   */
  readonly isInteractiveClient: (clientId: string) => Promise<boolean>;
}

// ============================================================================
// Client Authentication (RFC 6749 §2.3.1)
// ============================================================================

/** The secret-based credentials a client presented — with HTTP Basic or in the request body. */
function extractCredentials(req: Request): BasicCredentials {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
  const basic = parseBasicAuth(authorization);
  const bodyId = typeof body["client_id"] === "string" ? body["client_id"] : undefined;
  const bodySecret = typeof body["client_secret"] === "string" ? body["client_secret"] : undefined;

  // RFC 6749 §2.3: a client must not use more than one authentication method per request.
  if (basic && bodySecret !== undefined) {
    throw new InvalidRequestError("Use either HTTP Basic or client_secret in the body, not both");
  }
  if (basic && bodyId !== undefined && bodyId !== basic.primary.clientId && bodyId !== basic.literal?.clientId) {
    throw new InvalidRequestError("client_id in the body does not match the Basic credentials");
  }

  const presented: BasicCredentials = basic ?? { primary: { clientId: bodyId ?? "", clientSecret: bodySecret ?? "" } };
  if (!presented.primary.clientId || !presented.primary.clientSecret) {
    throw new InvalidClientError("Client authentication is required");
  }
  // Form-decoding never lengthens a value, so bounding what came over the wire bounds both readings.
  const wire = presented.literal ?? presented.primary;
  if (wire.clientId.length > MAX_CREDENTIAL_LENGTH || wire.clientSecret.length > MAX_CREDENTIAL_LENGTH) {
    throw new InvalidClientError("Invalid client credentials");
  }
  return presented;
}

/** Constant-time string equality (compares fixed-length digests, so length does not leak). */
function secretsEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash("sha256").update(a).digest();
  const digestB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

// ============================================================================
// Request Parameters
// ============================================================================

function parseScopes(value: unknown): string[] {
  return typeof value === "string" ? value.split(" ").filter(Boolean) : [];
}

function parseResource(value: unknown, isOwnResource: (resource: URL) => boolean): URL | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !URL.canParse(value)) {
    throw new InvalidTargetError("resource must be an absolute URI");
  }
  const resource = new URL(value);
  if (!isOwnResource(resource)) {
    throw new InvalidTargetError("resource does not identify this server");
  }
  return resource;
}

// ============================================================================
// Machine Clients
// ============================================================================

/** A machine client as far as this server's own records identify it. */
interface IdentifiedClient {
  readonly clientId: string;
  /** The client from the configuration — its secret or key is verified at this point. */
  readonly registered: RegisteredClient | undefined;
  /** The secret-based credentials presented; `undefined` for a client that proved a key. */
  readonly presented: BasicCredentials | undefined;
  readonly method: "private_key_jwt" | "client_secret";
}

type RegisteredClients = ReadonlyMap<string, RegisteredClient>;

function indexClients(clients: readonly RegisteredClient[] | undefined): RegisteredClients {
  return new Map((clients ?? []).map((client) => [client.id, client]));
}

/**
 * Reads which client a request claims to come from, and with what. Nothing is verified
 * here except what was verified further up (a proven key) — see {@link assertOwnCredentials}.
 *
 * @throws {InvalidClientError} when no credentials were presented
 * @throws {UnauthorizedClientError} when a client proved a key but is not registered here
 */
function identifyClient(req: Request, registeredClients: RegisteredClients): IdentifiedClient {
  // A client that proved its key further up (private_key_jwt) is authenticated already.
  const asserted = assertedClientOf(req);
  if (asserted !== undefined) {
    const registered = registeredClients.get(asserted);
    // Only a client the configuration knows stands for a principal here. Any other one has
    // proven who it is — which does not say whom it may act as.
    if (!registered) {
      throw new UnauthorizedClientError("This client is not registered for the client_credentials grant");
    }
    return { clientId: registered.id, registered, presented: undefined, method: "private_key_jwt" };
  }

  const presented = extractCredentials(req);
  const readings = presented.literal ? [presented.primary, presented.literal] : [presented.primary];
  const registered = readings.map((reading) => registeredClients.get(reading.clientId)).find((client) => client);
  return {
    clientId: registered?.id ?? presented.primary.clientId,
    registered,
    presented,
    method: "client_secret",
  };
}

/**
 * Verifies the secret of a client from the configuration. A registered `client_id` never
 * falls through to the consumer with a wrong secret. The secret is accepted in either
 * reading; all of them are compared, without an early exit. A client that has only a key
 * has no secret that could match.
 *
 * @throws {InvalidClientError} when the client is registered and its secret does not match
 */
function assertOwnCredentials(client: IdentifiedClient): void {
  const { registered, presented } = client;
  if (!registered || !presented) return;
  const { id, secret } = registered;
  const readings = presented.literal ? [presented.primary, presented.literal] : [presented.primary];
  const matches = readings.map(
    (reading) => secret !== undefined && reading.clientId === id && secretsEqual(reading.clientSecret, secret),
  );
  if (!matches.includes(true)) throw new InvalidClientError("Invalid client credentials");
}

/** Answers a refused request (RFC 6749 §5.2) and records it. */
function refuse(
  res: Response,
  error: unknown,
  action: "client_credentials" | "client_revocation",
  client: IdentifiedClient | undefined,
): void {
  const oauthError =
    error instanceof OAuthError ? error : new ServerError("The authorization server encountered an error");
  if (!(error instanceof OAuthError)) {
    logger.error("%s failed: %s", action, error instanceof Error ? error.message : String(error));
  }

  // Only a client the configuration knows is named; anything else stays a digest.
  const named = client?.registered?.id ?? (client?.presented && unverifiedRef(client.presented.primary.clientId));
  logAuditEvent({
    category: "auth",
    action,
    outcome: oauthError instanceof ServerError ? "failure" : "denied",
    detail: { ...(named !== undefined && { client: named }), error: oauthError.errorCode },
  });

  sendClientAuthError(res, oauthError);
}

// ============================================================================
// Token Handler
// ============================================================================

/**
 * Creates the Express handler for `grant_type=client_credentials`.
 *
 * Mount it on `POST /token` **before** the SDK token handler, behind a urlencoded body
 * parser. Requests with any other grant type are passed to `next()` untouched.
 *
 * @param deps - Grant configuration, the token store, and the resource check
 * @returns Express request handler
 */
export function createClientCredentialsHandler(deps: ClientCredentialsHandlerDeps): RequestHandler {
  const { config, tokenStore, isOwnResource } = deps;
  const registeredClients = indexClients(config.clients);

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body["grant_type"] !== "client_credentials") {
      next();
      return;
    }

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");

    let client: IdentifiedClient | undefined;
    try {
      client = identifyClient(req, registeredClients);
      assertOwnCredentials(client);
      const { clientId, registered } = client;
      const scopes = parseScopes(body["scope"]);
      const resource = parseResource(body["resource"], isOwnResource);

      const principal = await config.authenticate({
        clientId,
        ...(registered
          ? { registered: { id: registered.id, scopes: registered.scopes, description: registered.description } }
          : { clientSecret: client.presented?.primary.clientSecret }),
        scopes,
        ...(resource !== undefined && { resource }),
        purpose: "token",
      });
      if (!principal) throw new InvalidClientError("Invalid client credentials");

      // The registered scope cap is enforced here, not left to the consumer.
      const cap = registered?.scopes;
      const authInfo: AuthInfo = cap
        ? { ...principal, scopes: principal.scopes.filter((s) => cap.includes(s)) }
        : principal;

      const tokens = tokenStore.createGrant({
        clientId,
        authInfo,
        requestedScopes: scopes,
        resource,
        refreshable: false,
        // DPoP: bound to the key the client proved with this request, when it sent a proof.
        dpopKey: currentDpopKey(),
      });

      logAuditEvent({
        category: "auth",
        action: "client_credentials",
        outcome: "success",
        actor: { userId: authInfo.clientId },
        detail: { client: clientId, registered: registered !== undefined, method: client.method, scopes: tokens.scope },
      });
      res.status(200).json(tokens);
    } catch (error) {
      refuse(res, error, "client_credentials", client);
    }
  };
}

// ============================================================================
// Revocation Handler (RFC 7009)
// ============================================================================

/** The `client_id`s a revocation request names, however it authenticates. */
function namedClientIds(req: Request, body: Record<string, unknown>): string[] {
  const asserted = assertedClientOf(req);
  if (asserted !== undefined) return [asserted];
  const ids: string[] = [];
  if (typeof body["client_id"] === "string" && body["client_id"] !== "") ids.push(body["client_id"]);
  try {
    const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const basic = parseBasicAuth(authorization);
    if (basic) ids.push(basic.primary.clientId, ...(basic.literal ? [basic.literal.clientId] : []));
  } catch {
    // Malformed Basic credentials are answered below, by whoever authenticates the request.
  }
  return ids;
}

/**
 * Creates the Express handler that lets a machine client revoke a token it was issued with
 * the `client_credentials` grant.
 *
 * Mount it on `POST /revoke` **before** the SDK revocation handler, behind a urlencoded body
 * parser (and behind the client-assertion handler). A request of a client of the
 * authorization-code flow is passed to `next()` untouched.
 *
 * The client authenticates exactly as it does for a token: a client from the configuration
 * by its secret or key; any other one is put to the consumer's `authenticate` hook, with
 * `purpose: "revocation"`.
 *
 * @param deps - Grant configuration, the token store, and which clients are not this handler's
 * @returns Express request handler
 */
export function createClientCredentialsRevocationHandler(deps: ClientCredentialsRevocationDeps): RequestHandler {
  const { config, tokenStore, isInteractiveClient } = deps;
  const registeredClients = indexClients(config.clients);

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const named = namedClientIds(req, body);
    // Without a client the request is malformed, and a client of the authorization-code
    // flow authenticates against the SDK's client store: both are the SDK handler's.
    const ours = named.some((id) => registeredClients.has(id));
    if (named.length === 0 || (!ours && (await Promise.all(named.map(isInteractiveClient))).includes(true))) {
      next();
      return;
    }

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");

    let client: IdentifiedClient | undefined;
    try {
      client = identifyClient(req, registeredClients);
      assertOwnCredentials(client);
      // RFC 7009 §2.1: the client is authenticated before anything is said about the token.
      if (!client.registered) {
        const known = await config.authenticate({
          clientId: client.clientId,
          clientSecret: client.presented?.primary.clientSecret,
          scopes: [],
          purpose: "revocation",
        });
        if (!known) throw new InvalidClientError("Invalid client credentials");
      }

      const token = body["token"];
      if (typeof token !== "string" || token === "") throw new InvalidRequestError("token is required");
      // §2.2: a token this server does not know is not an error. One that was issued to
      // another client is (§2.1) — the store refuses that.
      const revoked = tokenStore.revoke(token, client.clientId);

      logAuditEvent({
        category: "auth",
        action: "client_revocation",
        outcome: "success",
        detail: { client: client.clientId, registered: client.registered !== undefined, revoked },
      });
      res.status(200).json({});
    } catch (error) {
      refuse(res, error, "client_revocation", client);
    }
  };
}
