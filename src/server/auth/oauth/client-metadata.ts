/**
 * Client ID Metadata Documents — clients that identify themselves by URL.
 *
 * The `client_id` is an `https:` URL; what the client is (its name, where it may send
 * people back to, how it authenticates) is a JSON document published at that URL. The
 * authorization server fetches it when it meets the client for the first time, so client
 * and server need no prior relationship and no registration that can get lost.
 *
 * Implements `draft-ietf-oauth-client-id-metadata-document` as the MCP authorization
 * specification requires it of an authorization server:
 *
 * - the identifier is a well-formed Client Identifier URL (§3),
 * - the document is fetched without following redirects, from a public address only, up to
 *   5 kB (§5, §8.6, §8.7 — see `./public-fetch.ts`),
 * - its `client_id` equals the URL character for character; `client_name` and
 *   `redirect_uris` are present; it carries no secret and declares no secret-based
 *   authentication (§4, §4.1, MCP),
 * - it is cached as its `Cache-Control` says, within bounds; failures and invalid documents
 *   are never cached (§5.2).
 *
 * A client's keys are read again ahead of time when an assertion arrives that none of the
 * known keys verifies — a client that replaced its key is not locked out until the cache
 * expires — but at most once a minute per client.
 *
 * @module server/auth/oauth/client-metadata
 */

import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { logger as baseLogger } from "../../../logger/index.js";
import { logAuditEvent } from "../../../logger/audit/index.js";
import { publicKeysOf, type PublicJwk } from "./client-keys.js";
import { parseClientRedirectUri } from "./http.js";
import { fetchPublicJson, PublicFetchHttpError, type FetchedJson } from "./public-fetch.js";
import { BoundedMap } from "../../../utils/bounded-map.js";
import { errorMessage } from "../../../utils/error-helpers.js";

const logger = baseLogger.child({ component: "oauth-client-metadata" });

// ============================================================================
// Constants
// ============================================================================

/** §8.7: "The recommended maximum size to read is 5 kilobytes." */
const DOCUMENT_MAX_BYTES = 5 * 1024;
/** A key set a document refers to (`jwks_uri`) has no recommended size; a generous bound. */
const JWKS_MAX_BYTES = 64 * 1024;
/** Longest identifier that is looked at all. */
const MAX_CLIENT_ID_LENGTH = 2048;
const MAX_CLIENT_NAME_LENGTH = 200;

/** How long a document is kept when it does not say (§5.2 leaves the bounds to the server). */
const CACHE_DEFAULT_MS = 15 * 60 * 1000;
/** Lower bound: one sign-in — authorization request and token request — sees one document. */
const CACHE_MIN_MS = 5 * 60 * 1000;
/** Upper bound: a document that changed is noticed within a day, whatever it claims. */
const CACHE_MAX_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_CLIENTS = 500;

/**
 * How many documents are fetched at the same time. Every fetch is started by a request of
 * somebody this server does not know yet; beyond this, further ones are turned away until
 * one finishes, so that such requests cannot pile up connections without bound.
 */
const MAX_CONCURRENT_FETCHES = 16;

/** How often a client's keys are read again on request (see {@link ClientMetadataResolver.keys}). */
const KEY_REFRESH_INTERVAL_MS = 60 * 1000;

/** Error codes of a document that could not be reached at all — as opposed to one that was refused. */
const UNREACHABLE = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

/** No fetch was started because too many are under way (see {@link MAX_CONCURRENT_FETCHES}). */
class BusyError extends Error {
  constructor() {
    super("too many client documents are being fetched right now");
    this.name = "BusyError";
  }
}

/** Whether a document was not obtained at all — nothing was learned about the client. */
function couldNotBeReached(error: unknown): boolean {
  return error instanceof BusyError || UNREACHABLE.has(String((error as { code?: unknown } | null)?.code));
}

/** TLS failures, by the codes Node gives them: a lapsed certificate says nothing about the client. */
const TLS_FAILURE = /^(CERT_|ERR_TLS_|ERR_SSL_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_|HOSTNAME_MISMATCH)/;

/**
 * Whether a read ahead of time failed for a reason that says nothing about the client: its site is
 * having trouble, for now. A definite answer (`404`, or a document that is not acceptable) does.
 */
function saysNothingAboutClient(error: unknown): boolean {
  if (couldNotBeReached(error)) return true;
  if (error instanceof PublicFetchHttpError) {
    return error.status >= 500 || error.status === 408 || error.status === 429;
  }
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  return name === "TimeoutError" || code === "ABORT_ERR" || TLS_FAILURE.test(String(code));
}

/** Authentication methods that rest on a shared secret — which such a client cannot have (§4.1). */
const SECRET_BASED_AUTH = new Set(["client_secret_basic", "client_secret_post", "client_secret_jwt"]);

/** `token_endpoint_auth_method` values this server can honour for such a client. */
type MetadataClientAuth = "none" | "private_key_jwt";

// ============================================================================
// Types
// ============================================================================

/** Fetches a JSON document for the resolver; the default is {@link fetchPublicJson}. */
export type FetchClientDocument = (url: string, maxBytes: number) => Promise<FetchedJson>;

/** Options of {@link createClientMetadataResolver}. */
export interface ClientMetadataOptions {
  /**
   * Hosts whose clients are accepted — a domain trust policy (§8.9). An entry is a host name
   * (`claude.ai`) or a wildcard for a domain and everything below it (`*.example.com`). Omit
   * to accept clients from anywhere.
   */
  readonly allowedHosts?: readonly string[] | undefined;
  /**
   * Also fetch documents from the loopback interface. For development, on a server that
   * itself runs on loopback (§8.6); never in production.
   *
   * @default false
   */
  readonly allowLoopback?: boolean | undefined;
  /** How many clients are remembered at once. @default 500 */
  readonly maxClients?: number | undefined;
  /**
   * Replaces how documents are fetched. The default refuses every address that is not public
   * and follows no redirect; a replacement carries that responsibility itself.
   */
  readonly fetchDocument?: FetchClientDocument | undefined;
}

/** Resolves clients that identify themselves by URL. */
export interface ClientMetadataResolver {
  /**
   * The client behind a Client Identifier URL, or `undefined` when there is no acceptable
   * document there. Never throws: the reason is logged, the client is simply unknown.
   */
  resolve(clientId: string): Promise<OAuthClientInformationFull | undefined>;
  /**
   * The public keys a client authenticates with (`jwks`, or the document at `jwks_uri`),
   * or `undefined` when it publishes none.
   *
   * @param options.refresh - Read the client's document and keys again instead of answering
   *   from the cache — for when an assertion was signed with a key that is not among the
   *   known ones. Honoured at most once a minute per client; otherwise the cached keys are
   *   returned.
   */
  keys(clientId: string, options?: { readonly refresh?: boolean }): Promise<readonly PublicJwk[] | undefined>;
}

interface CachedClient {
  readonly client: OAuthClientInformationFull;
  readonly expiresAt: number;
  /** Keys fetched from `jwks_uri`, kept as long as the document they belong to. */
  keys?: readonly PublicJwk[] | undefined;
}

// ============================================================================
// Client Identifier URL (§3)
// ============================================================================

/** Whether a `client_id` is meant as a Client Identifier URL — it then is nothing else. */
export function isClientIdentifierUrl(clientId: string): boolean {
  return /^https:\/\//i.test(clientId);
}

/**
 * Checks a Client Identifier URL against §3 and returns it parsed.
 *
 * The identifier stays the string it is — it is compared character by character, never
 * normalised — so the checks that depend on how it is written look at the string itself.
 *
 * @throws With the rule that is broken
 */
export function parseClientIdentifierUrl(clientId: string): URL {
  if (clientId.length > MAX_CLIENT_ID_LENGTH) throw new Error("the identifier is too long");
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    throw new Error("the identifier is not a URL");
  }
  if (url.protocol !== "https:") throw new Error("the identifier must use https");
  if (url.username !== "" || url.password !== "") throw new Error("the identifier must not contain credentials");
  if (clientId.includes("#")) throw new Error("the identifier must not contain a fragment");

  const afterScheme = clientId.slice(clientId.indexOf("//") + 2);
  const pathStart = afterScheme.indexOf("/");
  if (pathStart < 0) throw new Error("the identifier must contain a path");
  const path = afterScheme.slice(pathStart).split("?")[0] ?? "";
  // Dot segments, also in their percent-encoded spelling: a URL parser resolves both.
  if (path.split("/").some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))) {
    throw new Error("the identifier must not contain dot segments");
  }
  return url;
}

/** Whether a host is covered by a trust policy entry (`host` or `*.domain`). */
function hostAllowed(hostname: string, allowedHosts: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return allowedHosts.some((entry) => {
    const pattern = entry.trim().toLowerCase();
    if (pattern.startsWith("*.")) return host === pattern.slice(2) || host.endsWith(pattern.slice(1));
    return host === pattern;
  });
}

// ============================================================================
// Document (§4)
// ============================================================================

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined;
}

/**
 * Turns a fetched document into the client it describes.
 *
 * @throws With what is wrong with the document
 */
export function parseClientMetadataDocument(clientId: string, document: unknown): OAuthClientInformationFull {
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    throw new Error("the document is not a JSON object");
  }
  const doc = document as Record<string, unknown>;

  // §4: simple string comparison — `https://example.com/client` and
  // `https://example.com:443/client` are two different clients.
  if (doc["client_id"] !== clientId) throw new Error("its client_id is not the URL it was fetched from");

  const name = doc["client_name"];
  if (typeof name !== "string" || name.trim() === "") throw new Error("it has no client_name");

  if ("client_secret" in doc || "client_secret_expires_at" in doc) {
    throw new Error("it contains a client secret, which such a client cannot have");
  }

  const declaredAuth = doc["token_endpoint_auth_method"];
  if (declaredAuth !== undefined && typeof declaredAuth !== "string") {
    throw new Error("its token_endpoint_auth_method is not a string");
  }
  if (declaredAuth !== undefined && SECRET_BASED_AUTH.has(declaredAuth)) {
    throw new Error(`it declares ${declaredAuth}, which needs a shared secret`);
  }
  // Without a declaration the client is a public one: the registry default
  // (client_secret_basic) is exactly what such a client cannot use.
  const auth = declaredAuth ?? "none";
  if (auth !== "none" && auth !== "private_key_jwt") {
    throw new Error(`it declares ${auth}, which this server does not support`);
  }

  const jwksUri = doc["jwks_uri"];
  if (jwksUri !== undefined && (typeof jwksUri !== "string" || !URL.canParse(jwksUri))) {
    throw new Error("its jwks_uri is not a URL");
  }
  if (doc["jwks"] !== undefined && jwksUri !== undefined) {
    throw new Error("it has both jwks and jwks_uri (RFC 7591 allows one)");
  }
  if (doc["jwks"] !== undefined) publicKeysOf(doc["jwks"]);
  if (auth === "private_key_jwt" && doc["jwks"] === undefined && jwksUri === undefined) {
    throw new Error("it declares private_key_jwt but publishes no keys");
  }

  // Only what this server would send a browser back to, by the same rule as for every client.
  const redirectUris = (stringArray(doc["redirect_uris"]) ?? []).filter((uri) => parseClientRedirectUri(uri) !== null);
  if (redirectUris.length === 0) throw new Error("it has no usable redirect_uris");

  const grantTypes = stringArray(doc["grant_types"]);
  const responseTypes = stringArray(doc["response_types"]);
  const clientUri = doc["client_uri"];
  const scope = doc["scope"];
  const authMethod: MetadataClientAuth = auth;

  return {
    client_id: clientId,
    client_name: name.trim().slice(0, MAX_CLIENT_NAME_LENGTH),
    redirect_uris: redirectUris,
    token_endpoint_auth_method: authMethod,
    ...(grantTypes && { grant_types: grantTypes }),
    ...(responseTypes && { response_types: responseTypes }),
    ...(typeof scope === "string" && { scope }),
    ...(typeof clientUri === "string" && URL.canParse(clientUri) && { client_uri: clientUri }),
    ...(doc["jwks"] !== undefined && { jwks: doc["jwks"] }),
    ...(typeof jwksUri === "string" && { jwks_uri: jwksUri }),
  };
}

// ============================================================================
// Caching (§5.2)
// ============================================================================

/** How long a document may be kept, from its `Cache-Control` header, within this server's bounds. */
export function cacheLifetimeMs(cacheControl: string | undefined): number {
  if (cacheControl === undefined) return CACHE_DEFAULT_MS;
  const directives = cacheControl.toLowerCase();
  if (/\bno-(?:store|cache)\b/.test(directives)) return CACHE_MIN_MS;
  const maxAge = /\bmax-age\s*=\s*(\d+)/.exec(directives)?.[1];
  if (maxAge === undefined) return CACHE_DEFAULT_MS;
  return Math.min(CACHE_MAX_MS, Math.max(CACHE_MIN_MS, Number(maxAge) * 1000));
}

// ============================================================================
// Resolver
// ============================================================================

/**
 * Creates the resolver for clients that identify themselves by URL.
 *
 * @param options - Trust policy, capacity and the development exception for loopback
 */
export function createClientMetadataResolver(options: ClientMetadataOptions = {}): ClientMetadataResolver {
  const allowLoopback = options.allowLoopback === true;
  const fetchFrom: FetchClientDocument =
    options.fetchDocument ?? ((url, maxBytes) => fetchPublicJson(url, { maxBytes, allowLoopback }));
  const maxClients = options.maxClients ?? DEFAULT_MAX_CLIENTS;
  const cache = new BoundedMap<string, CachedClient>(maxClients);
  // When each client's keys were last read again on request.
  const keysRefreshedAt = new BoundedMap<string, number>(maxClients);
  // One fetch per identifier at a time, however many requests are waiting for it.
  const loading = new Map<string, Promise<OAuthClientInformationFull | undefined>>();

  let fetching = 0;
  const fetchDocument: FetchClientDocument = async (url, maxBytes) => {
    if (fetching >= MAX_CONCURRENT_FETCHES) throw new BusyError();
    fetching++;
    try {
      return await fetchFrom(url, maxBytes);
    } finally {
      fetching--;
    }
  };

  const fresh = (clientId: string): CachedClient | undefined => {
    const entry = cache.get(clientId);
    if (entry && entry.expiresAt > Date.now()) return entry;
    return undefined;
  };

  /**
   * Fetches a client's document and keeps it.
   *
   * @param held - The document already held for the client, when this is a read ahead of
   *   time: if the new one cannot be reached right now, the held one stays in place for the
   *   rest of its lifetime — an outage of the client's website must not take effect sooner
   *   just because somebody made this server look.
   */
  async function load(clientId: string, held?: CachedClient): Promise<OAuthClientInformationFull | undefined> {
    try {
      const url = parseClientIdentifierUrl(clientId);
      if (options.allowedHosts && !hostAllowed(url.hostname, options.allowedHosts)) {
        throw new Error(`clients published at ${url.hostname} are not accepted by this server's trust policy`);
      }
      const fetched = await fetchDocument(clientId, DOCUMENT_MAX_BYTES);
      const client = parseClientMetadataDocument(clientId, fetched.body);
      cache.set(clientId, { client, expiresAt: Date.now() + cacheLifetimeMs(fetched.cacheControl) });
      logger.info('Client "%s" identified by its metadata document at %s', client.client_name, clientId);
      logAuditEvent({
        category: "auth",
        action: "client_metadata",
        outcome: "success",
        detail: { client: clientId, auth: client.token_endpoint_auth_method },
      });
      return client;
    } catch (error) {
      const reason = errorMessage(error);
      const unreachable = couldNotBeReached(error);
      if (held && saysNothingAboutClient(error)) {
        logger.debug(
          "Client metadata document %s could not be read again (%s) — keeping the one held",
          clientId,
          reason,
        );
        return held.client;
      }
      // §5.2: neither a failure nor an invalid document is cached — and a document that was
      // acceptable before no longer vouches for the client.
      cache.delete(clientId);
      if (unreachable && !(error instanceof BusyError)) {
        // Not the client's fault, and quite possibly this server's: say what the way out is.
        logger.warn(
          "Client metadata document %s could not be fetched: %s. This needs outbound HTTPS from this server; " +
            "where there is none, set MCP_AUTH_CLIENT_METADATA=false and clients register with the server instead.",
          clientId.slice(0, 200),
          reason,
        );
      } else {
        logger.warn("Client metadata document %s not accepted: %s", clientId.slice(0, 200), reason);
      }
      logAuditEvent({
        category: "auth",
        action: "client_metadata",
        outcome: "denied",
        detail: { client: clientId.slice(0, 200), reason },
      });
      return undefined;
    }
  }

  /** Starts a fetch for a client unless one is under way, and returns its outcome. */
  function fetchOnce(clientId: string, held?: CachedClient): Promise<OAuthClientInformationFull | undefined> {
    let pending = loading.get(clientId);
    if (!pending) {
      pending = load(clientId, held).finally(() => loading.delete(clientId));
      loading.set(clientId, pending);
    }
    return pending;
  }

  function resolve(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const cached = fresh(clientId);
    return cached ? Promise.resolve(cached.client) : fetchOnce(clientId);
  }

  return {
    resolve,

    async keys(clientId: string, keyOptions = {}): Promise<readonly PublicJwk[] | undefined> {
      const held = fresh(clientId);
      let client: OAuthClientInformationFull | undefined;
      const now = Date.now();
      if (
        held &&
        keyOptions.refresh === true &&
        now - (keysRefreshedAt.get(clientId) ?? 0) >= KEY_REFRESH_INTERVAL_MS
      ) {
        keysRefreshedAt.set(clientId, now);
        // The document says where the keys are, or carries them: read it again, and with it
        // (a new document is kept without keys) the key set it refers to.
        client = await fetchOnce(clientId, held);
      } else {
        client = await resolve(clientId);
      }
      if (!client) return undefined;
      if (client.jwks !== undefined) return publicKeysOf(client.jwks);
      if (client.jwks_uri === undefined) return undefined;

      const entry = fresh(clientId);
      if (entry?.keys) return entry.keys;
      try {
        // §8.6 covers every URL a document names: the same guarded fetch.
        const keys = publicKeysOf((await fetchDocument(client.jwks_uri, JWKS_MAX_BYTES)).body);
        if (entry) entry.keys = keys;
        return keys;
      } catch (error) {
        logger.warn("Key set of client %s not accepted: %s", clientId.slice(0, 200), errorMessage(error));
        return undefined;
      }
    },
  };
}
