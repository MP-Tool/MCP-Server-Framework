/**
 * OAuth Provider Presets — built-in provider definitions.
 *
 * Each preset declares everything that is specific to a provider type: default
 * scopes, token-endpoint content type, how endpoints are resolved (static vs. OIDC
 * discovery), and how the person who signed in is read from the provider's claims.
 *
 * Adding a new built-in provider = adding one entry to {@link OAUTH_PRESETS}.
 * Pure data + readers — no I/O. OIDC discovery is performed by the factory in
 * `./provider.ts`, driven by each preset's `resolution`.
 *
 * @module server/auth/oauth/presets
 */

import type { OAuthProviderType, UpstreamEndpoints, UpstreamIdentity } from "./types.js";

// ============================================================================
// Constants
// ============================================================================

/** Default OIDC scopes requested from upstream providers. */
export const DEFAULT_OIDC_SCOPES = ["openid", "email", "profile"] as const;

/** Default GitHub scopes. */
export const DEFAULT_GITHUB_SCOPES = ["read:user", "user:email"] as const;

/** GitHub's well-known OAuth endpoints. */
export const GITHUB_ENDPOINTS: UpstreamEndpoints = {
  authorizationUrl: "https://github.com/login/oauth/authorize",
  tokenUrl: "https://github.com/login/oauth/access_token",
  userinfoUrl: "https://api.github.com/user",
};

/** Google's issuer identifier. */
export const GOOGLE_DEFAULT_ISSUER = "https://accounts.google.com";

/** Provider types that have a preset (everything except the explicit-endpoint `oauth2`). */
export type PresetProviderType = Exclude<OAuthProviderType, "oauth2">;

// ============================================================================
// Identity Readers
// ============================================================================

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Reads the person from OIDC claims (ID token, completed from UserInfo). */
function describeOidcUser(claims: Readonly<Record<string, unknown>>): UpstreamIdentity | undefined {
  const subject = optionalString(claims["sub"]);
  if (subject === undefined) return undefined;
  return {
    subject,
    username: optionalString(claims["preferred_username"]),
    displayName: optionalString(claims["name"]),
    email: optionalString(claims["email"]),
  };
}

/**
 * Reads the person from a GitHub user profile. The numeric `id` is the subject: a `login`
 * can be renamed and then taken by someone else.
 */
function describeGithubUser(profile: Readonly<Record<string, unknown>>): UpstreamIdentity | undefined {
  const id = profile["id"];
  if (typeof id !== "number" && typeof id !== "string") return undefined;
  return {
    subject: String(id),
    username: optionalString(profile["login"]),
    displayName: optionalString(profile["name"]),
    email: optionalString(profile["email"]),
  };
}

// ============================================================================
// Presets
// ============================================================================

/** Everything provider-specific for one built-in provider type. */
export interface OAuthPreset {
  readonly type: PresetProviderType;
  readonly defaultDisplayName: string;
  readonly defaultScopes: readonly string[];
  readonly tokenRequestContentType: "form" | "json";
  readonly upstreamAuthorizeParams?: Readonly<Record<string, string>>;
  /** How endpoints are obtained: fixed, or via OIDC discovery (with an optional default issuer). */
  readonly resolution:
    | { readonly kind: "static"; readonly endpoints: UpstreamEndpoints }
    | { readonly kind: "oidc"; readonly defaultIssuer?: string };
  /** Reads who signed in from the provider's claims; `undefined` when they name no one. */
  readonly describe: (claims: Readonly<Record<string, unknown>>) => UpstreamIdentity | undefined;
}

export const OAUTH_PRESETS: Record<PresetProviderType, OAuthPreset> = {
  github: {
    type: "github",
    defaultDisplayName: "GitHub",
    defaultScopes: DEFAULT_GITHUB_SCOPES,
    tokenRequestContentType: "json", // GitHub's token endpoint accepts JSON, not form-encoded
    upstreamAuthorizeParams: { response_type: "code" },
    resolution: { kind: "static", endpoints: GITHUB_ENDPOINTS },
    describe: describeGithubUser,
  },
  google: {
    type: "google",
    defaultDisplayName: "Google",
    defaultScopes: DEFAULT_OIDC_SCOPES,
    tokenRequestContentType: "form",
    upstreamAuthorizeParams: { response_type: "code" },
    resolution: { kind: "oidc", defaultIssuer: GOOGLE_DEFAULT_ISSUER },
    describe: describeOidcUser,
  },
  oidc: {
    type: "oidc",
    defaultDisplayName: "OIDC",
    defaultScopes: DEFAULT_OIDC_SCOPES,
    tokenRequestContentType: "form",
    upstreamAuthorizeParams: { response_type: "code" },
    resolution: { kind: "oidc" },
    describe: describeOidcUser,
  },
};
