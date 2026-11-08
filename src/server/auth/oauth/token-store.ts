/**
 * Token Store — server-issued access and refresh tokens.
 *
 * The authorization server's own token ledger. A successful authentication (a credential
 * login on the login page, or a `client_credentials` request) creates a {@link Grant}; the
 * store issues opaque bearer tokens for it and resolves them back to the grant's principal.
 *
 * Properties:
 * - **Opaque, high-entropy tokens** (256 bit, base64url). Only their SHA-256 digest is kept,
 *   so the in-memory ledger never holds a usable bearer token.
 * - **Bound grants**: every grant records the OAuth client it was issued to and the RFC 8707
 *   resource it is valid for.
 * - **Refresh token rotation** (OAuth 2.1 §4.3.1): each refresh consumes the presented token
 *   and issues a new one. Presenting a token that was already rotated — outside a short grace
 *   window for lost responses — is treated as theft and revokes the whole grant.
 * - **Re-validation on refresh**: the grant's optional `revalidate` hook re-checks the
 *   principal against its source of truth, so revoked credentials and changed permissions
 *   take effect at the next refresh.
 * - **Bounded lifetime**: `AuthInfo.expiresAt` of the principal caps every token of the grant.
 * - **Key binding** (DPoP, RFC 9449): an access token issued to a client that proved a key is
 *   bound to that key and says so (`token_type: "DPoP"`, `cnf.jkt` on verification); for a
 *   public client the refresh token is bound to it as well.
 *
 * Bounded-memory guarantees come from {@link BoundedMap} (FIFO cap + TTL sweep).
 *
 * @module server/auth/oauth/token-store
 */

import crypto from "node:crypto";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { SenderConstrainedAuthInfo } from "./dpop.js";
import type { CallerInfo } from "../caller.js";
import { randomUrlSafe, sha256Base64Url } from "./oidc-client.js";
import { BoundedMap } from "../../../utils/bounded-map.js";

// ============================================================================
// Constants
// ============================================================================

export const DEFAULT_ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * Window in which a just-rotated refresh token is still accepted. Covers a client that
 * never received the rotation response (network failure) and retries with the old token;
 * anything later is a replay.
 */
const REFRESH_REUSE_GRACE_MS = 10_000;

const TOKEN_BYTES = 32;

// ============================================================================
// Types
// ============================================================================

/**
 * Re-validates a grant's principal when its refresh token is used. Resolve `null` when it is
 * no longer valid. `caller` is the client presenting the refresh token — pass its address on
 * to the service that checks the principal, as for a sign-in. Throw
 * {@link TooManyAttemptsError} when that service refuses for now: the client gets 429 and the
 * refresh token stays usable.
 */
export type RevalidatePrincipal = (authInfo: AuthInfo, caller: CallerInfo) => Promise<AuthInfo | null>;

/** Input for {@link TokenStore.createGrant}. */
export interface GrantInput {
  /** OAuth client the grant is issued to (`client_id`). */
  readonly clientId: string;
  /**
   * The verified principal. Its `scopes` are the scopes it is entitled to; its optional
   * `expiresAt` (epoch seconds) caps the lifetime of every token issued for this grant.
   */
  readonly authInfo: AuthInfo;
  /** Scopes the client asked for. Omit or pass an empty list to grant everything entitled. */
  readonly requestedScopes?: readonly string[] | undefined;
  /** RFC 8707 resource the tokens are valid for. */
  readonly resource?: URL | undefined;
  /** Whether refresh tokens are issued. `false` for `client_credentials` (OAuth 2.1 §4.2). */
  readonly refreshable: boolean;
  /** Re-validates the principal on every refresh. */
  readonly revalidate?: RevalidatePrincipal | undefined;
  /**
   * DPoP: thumbprint of the key the client proved to hold. The access token is bound to it.
   */
  readonly dpopKey?: string | undefined;
  /**
   * Whether the refresh token is bound to {@link dpopKey} as well. Set for a public client,
   * which has nothing else that ties a refresh token to it (RFC 9449 §5); a client that
   * authenticates is held to its credentials instead and may change its DPoP key.
   */
  readonly bindRefreshToken?: boolean | undefined;
}

/** Options for {@link createTokenStore}. */
export interface TokenStoreOptions {
  /** Access token lifetime in ms. @default 3600000 (1 hour) */
  readonly accessTokenTtlMs?: number | undefined;
  /** Refresh token lifetime in ms. @default 2592000000 (30 days) */
  readonly refreshTokenTtlMs?: number | undefined;
  /** Maximum number of live grants; the oldest is evicted past this cap. */
  readonly maxGrants: number;
}

/** The server-issued token ledger. */
export interface TokenStore {
  /**
   * Records a grant and issues its first tokens.
   * @throws {InvalidGrantError} when the principal has already expired
   */
  createGrant(input: GrantInput): OAuthTokens;
  /**
   * Resolves an access token to its principal. A token bound to a key names it as
   * `cnf.jkt` — whoever accepts the token has to check the proof that goes with it.
   * @returns `undefined` when the token was not issued by this store
   * @throws {InvalidTokenError} when the token is known but expired or revoked
   */
  verify(accessToken: string): SenderConstrainedAuthInfo | undefined;
  /** Whether `refreshToken` was issued by this store (valid or not). */
  ownsRefreshToken(refreshToken: string): boolean;
  /**
   * Rotates a refresh token and issues new tokens.
   * @param dpopKey - Thumbprint of the key the client proved with this request, if any; the
   *   new access token is bound to it
   * @param caller - The client presenting the token, for the principal's re-validation
   * @throws {InvalidGrantError} when the token is invalid, expired, replayed, bound to a
   *   different client or key, or its principal no longer validates
   * @throws {InvalidTargetError} when `resource` is not the resource the grant was issued for
   */
  rotate(
    refreshToken: string,
    clientId: string,
    requestedScopes?: readonly string[],
    resource?: URL,
    dpopKey?: string,
    caller?: CallerInfo,
  ): Promise<OAuthTokens>;
  /**
   * Revokes the grant an access or refresh token belongs to.
   * @returns whether the token was one of this store's
   * @throws {InvalidGrantError} when the token was issued to a different client (RFC 7009 §2.1)
   */
  revoke(token: string, clientId: string): boolean;
  /** Removes expired tokens and grants. */
  evictExpired(now?: number): void;
}

// ============================================================================
// Internal State
// ============================================================================

interface Grant {
  readonly id: string;
  readonly clientId: string;
  authInfo: AuthInfo;
  /** What was granted at sign-in, the upper bound of every token of this grant. */
  readonly scopes: readonly string[];
  readonly resource: URL | undefined;
  readonly refreshable: boolean;
  readonly revalidate: RevalidatePrincipal | undefined;
  /** Thumbprint of the key the grant's refresh tokens are bound to (DPoP, public clients). */
  readonly refreshKey: string | undefined;
  /** Latest expiry (ms) of any token issued for this grant — the grant is dead after it. */
  liveUntil: number;
}

interface AccessEntry {
  readonly grantId: string;
  readonly scopes: readonly string[];
  readonly expiresAt: number;
  /** Thumbprint of the key this token is bound to (DPoP), or `undefined` for a bearer token. */
  readonly boundKey: string | undefined;
}

interface RefreshEntry {
  readonly grantId: string;
  readonly expiresAt: number;
}

/** A refresh token that has been exchanged — kept to recognise a replay. */
interface SpentRefreshEntry extends RefreshEntry {
  /** When it was first exchanged; see {@link REFRESH_REUSE_GRACE_MS}. */
  readonly rotatedAt: number;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Scopes to grant: what was requested, limited to what the principal is entitled to.
 *
 * A request that names no entitled scope at all (none given, or only scopes this server does
 * not know) falls back to everything the principal is entitled to — RFC 6749 §3.3 lets the
 * server ignore the requested scope as long as it reports the one actually issued, which the
 * token response does. A request can therefore narrow a token but never leave it unusable.
 */
export function grantedScopes(requested: readonly string[] | undefined, entitled: readonly string[]): string[] {
  const narrowed = requested?.filter((scope) => entitled.includes(scope)) ?? [];
  return narrowed.length > 0 ? narrowed : [...entitled];
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Creates a {@link TokenStore}.
 *
 * @param options - Token lifetimes and capacity
 * @returns A new, empty token store
 */
export function createTokenStore(options: TokenStoreOptions): TokenStore {
  const accessTtlMs = options.accessTokenTtlMs ?? DEFAULT_ACCESS_TOKEN_TTL_MS;
  const refreshTtlMs = options.refreshTokenTtlMs ?? DEFAULT_REFRESH_TOKEN_TTL_MS;

  const grants = new BoundedMap<string, Grant>(options.maxGrants);
  // A grant has at most a handful of usable tokens at a time (the current pair, plus the
  // access tokens a refresh has superseded until they run out), so these maps get
  // proportionally more room.
  const accessTokens = new BoundedMap<string, AccessEntry>(options.maxGrants * 4);
  const refreshTokens = new BoundedMap<string, RefreshEntry>(options.maxGrants * 4);
  // Exchanged refresh tokens are remembered for as long as they would have been valid, so a
  // replay is recognised. A session that refreshes hourly leaves hundreds of them behind —
  // they are kept apart from the usable ones, so that when room runs out it is the oldest
  // replay record that goes, never the refresh token of someone's idle session.
  const spentRefreshTokens = new BoundedMap<string, SpentRefreshEntry>(options.maxGrants * 8);

  /** Latest instant (ms) a token of this grant may live to, or `undefined` when unbounded. */
  function principalExpiry(grant: Grant): number | undefined {
    return grant.authInfo.expiresAt === undefined ? undefined : grant.authInfo.expiresAt * 1000;
  }

  function issue(grant: Grant, tokenScopes: readonly string[], now: number, boundKey: string | undefined): OAuthTokens {
    const cap = principalExpiry(grant);
    if (cap !== undefined && cap <= now) {
      grants.delete(grant.id);
      throw new InvalidGrantError("The authenticated session has expired");
    }

    const accessExpiresAt = Math.min(now + accessTtlMs, cap ?? Infinity);
    const accessToken = randomUrlSafe(TOKEN_BYTES);
    accessTokens.set(sha256Base64Url(accessToken), {
      grantId: grant.id,
      scopes: tokenScopes,
      expiresAt: accessExpiresAt,
      boundKey,
    });
    grant.liveUntil = Math.max(grant.liveUntil, accessExpiresAt);

    // A refresh token is only worth issuing when it outlives the access token: a principal
    // that expires together with the access token cannot be refreshed anyway.
    const refreshExpiresAt = Math.min(now + refreshTtlMs, cap ?? Infinity);
    let refreshToken: string | undefined;
    if (grant.refreshable && refreshExpiresAt > accessExpiresAt) {
      refreshToken = randomUrlSafe(TOKEN_BYTES);
      refreshTokens.set(sha256Base64Url(refreshToken), { grantId: grant.id, expiresAt: refreshExpiresAt });
      grant.liveUntil = Math.max(grant.liveUntil, refreshExpiresAt);
    }

    return {
      access_token: accessToken,
      // RFC 9449 §5: a bound token says so, and is refused when presented as a bearer token.
      token_type: boundKey === undefined ? "bearer" : "DPoP",
      expires_in: Math.max(1, Math.floor((accessExpiresAt - now) / 1000)),
      scope: tokenScopes.join(" "),
      ...(refreshToken !== undefined && { refresh_token: refreshToken }),
    };
  }

  return {
    createGrant(input: GrantInput): OAuthTokens {
      const now = Date.now();
      const grant: Grant = {
        id: crypto.randomUUID(),
        clientId: input.clientId,
        authInfo: input.authInfo,
        scopes: grantedScopes(input.requestedScopes, input.authInfo.scopes),
        resource: input.resource,
        refreshable: input.refreshable,
        revalidate: input.revalidate,
        refreshKey: input.bindRefreshToken === true ? input.dpopKey : undefined,
        liveUntil: now,
      };
      grants.set(grant.id, grant);
      return issue(grant, grant.scopes, now, input.dpopKey);
    },

    verify(accessToken: string): SenderConstrainedAuthInfo | undefined {
      const key = sha256Base64Url(accessToken);
      const entry = accessTokens.get(key);
      if (!entry) return undefined;

      if (entry.expiresAt <= Date.now()) {
        accessTokens.delete(key);
        throw new InvalidTokenError("Access token has expired");
      }
      const grant = grants.get(entry.grantId);
      if (!grant) {
        accessTokens.delete(key);
        throw new InvalidTokenError("Access token has been revoked");
      }

      return {
        token: accessToken,
        clientId: grant.authInfo.clientId,
        scopes: [...entry.scopes],
        expiresAt: Math.floor(entry.expiresAt / 1000),
        ...(grant.resource !== undefined && { resource: grant.resource }),
        ...(grant.authInfo.extra !== undefined && { extra: grant.authInfo.extra }),
        ...(entry.boundKey !== undefined && { cnf: { jkt: entry.boundKey } }),
      };
    },

    ownsRefreshToken(refreshToken: string): boolean {
      const key = sha256Base64Url(refreshToken);
      return refreshTokens.has(key) || spentRefreshTokens.has(key);
    },

    async rotate(
      refreshToken: string,
      clientId: string,
      requestedScopes?: readonly string[],
      resource?: URL,
      dpopKey?: string,
      caller: CallerInfo = { remoteAddress: undefined },
    ): Promise<OAuthTokens> {
      const key = sha256Base64Url(refreshToken);
      const live = refreshTokens.get(key);
      const spent = live ? undefined : spentRefreshTokens.get(key);
      const entry = live ?? spent;
      if (!entry) throw new InvalidGrantError("Refresh token is invalid");

      const grant = grants.get(entry.grantId);
      if (!grant) {
        refreshTokens.delete(key);
        spentRefreshTokens.delete(key);
        throw new InvalidGrantError("Refresh token has been revoked");
      }
      // Checked before anything that mutates state: a different client presenting this token
      // must not be able to revoke the legitimate client's grant.
      if (grant.clientId !== clientId) {
        throw new InvalidGrantError("Refresh token was not issued to this client");
      }
      // The same goes for whoever presents it without the key it is bound to (RFC 9449 §5).
      if (grant.refreshKey !== undefined && grant.refreshKey !== dpopKey) {
        throw new InvalidGrantError("Refresh token is bound to a DPoP key that this request did not prove");
      }

      const now = Date.now();
      if (entry.expiresAt <= now) {
        refreshTokens.delete(key);
        spentRefreshTokens.delete(key);
        throw new InvalidGrantError("Refresh token has expired");
      }
      if (spent && now - spent.rotatedAt > REFRESH_REUSE_GRACE_MS) {
        // Replay of an already-exchanged token: someone other than the legitimate holder has
        // it (or had it). Neither party can be told apart, so the grant ends for both.
        grants.delete(grant.id);
        throw new InvalidGrantError("Refresh token reuse detected — the session has been revoked");
      }
      // RFC 8707 §2.2: a refresh may name the resource again, but not another one.
      if (resource !== undefined && grant.resource !== undefined && grant.resource.href !== resource.href) {
        throw new InvalidTargetError("resource does not match the one the session was issued for");
      }

      if (grant.revalidate) {
        // A failing check (e.g. the downstream service is unreachable) says nothing about the
        // principal: the error propagates and the token stays exchangeable, so the client can
        // simply retry.
        const fresh = await grant.revalidate(grant.authInfo, caller);
        if (!fresh) {
          grants.delete(grant.id);
          throw new InvalidGrantError("The authenticated principal is no longer valid");
        }
        grant.authInfo = fresh;
      }

      // The grant may have been revoked while the principal was being re-validated.
      if (!grants.has(grant.id)) throw new InvalidGrantError("Refresh token has been revoked");

      // RFC 6749 §6: a refresh may narrow the scope but never widen it beyond the grant, also
      // when the principal was given more since. A grant of which nothing is left has ended.
      const entitled = grant.authInfo.scopes;
      const grantScopes = grant.scopes.filter((scope) => entitled.includes(scope));
      if (grantScopes.length === 0 && grant.scopes.length > 0) {
        throw new InvalidGrantError("The principal no longer holds any scope of this grant");
      }
      let tokenScopes = grantScopes;
      if (requestedScopes && requestedScopes.length > 0) {
        tokenScopes = requestedScopes.filter((scope) => grantScopes.includes(scope));
        if (tokenScopes.length === 0) {
          throw new InvalidScopeError("The requested scope exceeds the scope of the original grant");
        }
      }

      const tokens = issue(grant, tokenScopes, now, dpopKey);
      // Marked as exchanged only now that tokens were issued for it — a request that failed
      // above leaves the token untouched. A retry inside the grace window finds it already
      // spent and leaves that record alone: the window stays anchored at the *first* exchange,
      // or a rotated token could be kept alive indefinitely by replaying it in time.
      if (live) {
        refreshTokens.delete(key);
        spentRefreshTokens.set(key, { grantId: grant.id, expiresAt: live.expiresAt, rotatedAt: now });
      }
      return tokens;
    },

    revoke(token: string, clientId: string): boolean {
      const key = sha256Base64Url(token);
      const grantId =
        accessTokens.get(key)?.grantId ?? refreshTokens.get(key)?.grantId ?? spentRefreshTokens.get(key)?.grantId;
      if (grantId === undefined) return false;

      // RFC 7009 §2.1: only the client a token was issued to may revoke it.
      const grant = grants.get(grantId);
      if (grant && grant.clientId !== clientId) {
        throw new InvalidGrantError("The token was not issued to this client");
      }
      accessTokens.delete(key);
      refreshTokens.delete(key);
      spentRefreshTokens.delete(key);
      // RFC 7009 §2.1: revoking either token ends the grant it belongs to.
      grants.delete(grantId);
      return true;
    },

    evictExpired(now: number = Date.now()): void {
      accessTokens.evictExpired(0, (entry) => entry.expiresAt, now);
      refreshTokens.evictExpired(0, (entry) => entry.expiresAt, now);
      spentRefreshTokens.evictExpired(0, (entry) => entry.expiresAt, now);
      grants.evictExpired(0, (grant) => grant.liveUntil, now);
    },
  };
}
