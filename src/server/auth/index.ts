/**
 * Auth Module
 *
 * Authentication and authorization for MCP sessions.
 * Provides OAuth 2.1 integration per MCP specification, token verification,
 * auth context for sessions, and guard functions for tool handlers.
 *
 * @module server/auth
 */

// Auth Context
export type { AuthInfo, AuthContext } from "./auth-context.js";
export { ANONYMOUS_AUTH, createAuthContext } from "./auth-context.js";

// Auth Types
export type {
  OAuthServerProvider,
  TokenVerifier,
  AuthProvider,
  AuthenticatedExtra,
  AuthOptions,
  ClientAssertionSupport,
  DpopSupport,
  RequestAuthenticator,
} from "./types.js";
export { isFullOAuthProvider } from "./types.js";

// Auth Guards
export { requireAuth, requireScope, requireScopes, hasScope, hasAllScopes, hasAnyScope } from "./guards.js";

// OAuth Provider
export { createOAuthProvider, LoginDeniedError } from "./oauth/index.js";
export type {
  OAuthProviderConfig,
  GithubProviderConfig,
  GoogleProviderConfig,
  OidcProviderConfig,
  OAuth2ProviderConfig,
  CreateOAuthProviderOptions,
  OAuthProviderResult,
  OAuthProviderType,
  ProviderContext,
  UpstreamIdentity,
  UpstreamLogin,
  UpstreamLoginConfig,
  UpstreamEndpoints,
  LocalLoginConfig,
  ClientCredentialsConfig,
  ClientCredentialsRequest,
  RegisteredClient,
  RevalidatePrincipal,
  AuthorizationServerOptions,
  ClientMetadataPolicy,
  PublicJwk,
  DpopVerifier,
  DpopVerifierOptions,
  DpopProofContext,
  SenderConstrainedAuthInfo,
} from "./oauth/index.js";

// Client keys (private_key_jwt) and DPoP for resource servers with their own token verifier
export {
  parsePublicKeys,
  createDpopVerifier,
  boundKeyOf,
  InvalidDpopProofError,
  UseDpopNonceError,
} from "./oauth/index.js";

// Login page rendering (custom branding via LoginPageRenderer)
export type { LoginPageRenderer, SelectableProvider, LocalLoginForm, LoginMethodDescriptor } from "./login.js";

// OAuth Discovery
export { fetchOidcDiscovery, getOidcDiscovery, clearOidcDiscoveryCache } from "./oauth/index.js";
export type { OidcDiscoveryDocument, OidcDiscoveryOptions } from "./oauth/index.js";

// Browser-based OAuth/OIDC login (interactive, for stdio-mode servers)
export { createBrowserOAuthLogin, deriveServerBaseUrl } from "./browser-login.js";
export type {
  BrowserOAuthLogin,
  BrowserOAuthConfig,
  BrowserOAuthResult,
  BrowserOAuthProvider,
} from "./browser-login.js";

// Session-auth binding (typed extra + identity-scoped store; stateful & stateless)
export { defineAuthExtra } from "./auth-extra.js";
export type { AuthExtraBinding, HasAuthExtra } from "./auth-extra.js";
export { createIdentityStore } from "./identity-store.js";
export type { IdentityStore, IdentityStoreOptions } from "./identity-store.js";
export { authIdentityKey } from "../../utils/auth-identity.js";
export type { AuthIdentitySource } from "../../utils/auth-identity.js";

// Declarative OAuth config resolution (generic [auth] section → provider configs)
export { resolveAuthConfig, toOAuthProviderConfigs, toRegisteredClients } from "./auth-config.js";
export type { ResolvedAuthConfig, AuthProviderInput, AuthClientInput } from "./auth-config.js";
