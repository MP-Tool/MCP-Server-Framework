/**
 * OAuth Module — internal barrel.
 *
 * Re-exports the public OAuth API consumed by {@link ../index.ts auth/index.ts}:
 * the unified {@link createOAuthProvider} factory, its config/option types, the
 * provider-identity/hook types, and the OIDC discovery utilities.
 *
 * The protocol engine (`core.ts`), presets (`presets.ts`), and HTTP/state helpers
 * are internal and not re-exported from the package barrel.
 *
 * @module server/auth/oauth
 */

export { createOAuthProvider, LoginDeniedError } from "./provider.js";
export type {
  OAuthProviderConfig,
  GithubProviderConfig,
  GoogleProviderConfig,
  OidcProviderConfig,
  OAuth2ProviderConfig,
  CreateOAuthProviderOptions,
} from "./provider.js";

export type {
  AuthorizationServerOptions,
  ClientMetadataPolicy,
  OAuthProviderResult,
  OAuthProviderType,
  ProviderContext,
  UpstreamIdentity,
  UpstreamLogin,
  UpstreamLoginConfig,
  UpstreamEndpoints,
  LocalLoginConfig,
} from "./core.js";

export type { ClientCredentialsConfig, ClientCredentialsRequest, RegisteredClient } from "./client-credentials.js";
export type { RevalidatePrincipal } from "./token-store.js";

// Client authentication with a key (private_key_jwt)
export { parsePublicKeys } from "./client-keys.js";
export type { PublicJwk } from "./client-keys.js";

// DPoP (RFC 9449) — for resource servers with a token verifier of their own
export { createDpopVerifier, boundKeyOf, InvalidDpopProofError, UseDpopNonceError } from "./dpop.js";
export type { DpopVerifier, DpopVerifierOptions, DpopProofContext, SenderConstrainedAuthInfo } from "./dpop.js";

export { fetchOidcDiscovery, getOidcDiscovery, clearOidcDiscoveryCache } from "./discovery.js";
export type { OidcDiscoveryDocument, OidcDiscoveryOptions } from "./discovery.js";
// resolveOidcProvider: used only within oauth/ — not re-exported
