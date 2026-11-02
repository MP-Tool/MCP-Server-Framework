/**
 * MCP Server Framework
 *
 * A production-ready framework for building Model Context Protocol servers.
 * Provides a clean, type-safe API for defining tools, resources, and prompts.
 *
 * @example Basic Server Setup
 * ```typescript
 * import { createServer, defineTool, text, z } from 'mcp-server-framework';
 *
 * const healthTool = defineTool({
 *   name: 'health',
 *   description: 'Check server health',
 *   input: z.object({}),
 *   handler: async () => text('OK'),
 * });
 *
 * const { start } = createServer({
 *   name: 'my-server',
 *   version: '1.0.0',
 *   transport: { mode: 'stdio' },
 * });
 *
 * await start();
 * ```
 *
 * ## Subpath Imports (Advanced)
 *
 * Internal modules are available via subpath imports for advanced use cases:
 * ```typescript
 * import { SessionManagerImpl } from 'mcp-server-framework/session';
 * import { startHttpTransport, createExpressApp } from 'mcp-server-framework/http';
 * import { withSpan, MCP_ATTRIBUTES } from 'mcp-server-framework/telemetry';
 * import { FrameworkErrorFactory } from 'mcp-server-framework/errors';
 * import { Logger } from 'mcp-server-framework/logger';
 * import { getFrameworkConfig } from 'mcp-server-framework/config';
 * ```
 *
 * @packageDocumentation
 * @module mcp-server-framework
 */

// ═══════════════════════════════════════════════════════════════════════════════
// PRIMARY API
// ═══════════════════════════════════════════════════════════════════════════════

// Server creation
export { createServer, configureLoggerFromEnv } from "./server/index.js";
export { McpServerBuilder } from "./server/index.js";

// Definition helpers (auto-register in global registries)
export { defineTool } from "./mcp/capabilities/tools/index.js";
export { defineResource, defineResourceTemplate } from "./mcp/capabilities/resources/index.js";
export { definePrompt } from "./mcp/capabilities/prompts/index.js";
export { defineApp } from "./mcp/capabilities/apps/index.js";
export { defineTask } from "./mcp/capabilities/tasks/index.js";

// Dynamic (ephemeral, session-bound) resources
export {
  DynamicResourceRegistry,
  getDynamicResourceRegistry,
  configureDynamicResourceRegistry,
  defineDynamicResourceTemplate,
} from "./mcp/capabilities/resources/index.js";
export type { DynamicResourceEntry } from "./mcp/capabilities/resources/index.js";

// Schema validation (Zod re-export — see DD-011)
export { z } from "zod";

// Response helpers
export { text, json, structured, error, image, audio, multi, resourceLink } from "./mcp/responses/index.js";

// Type guards
export { isHttpTransport } from "./server/index.js";
export { isStaticResource, isResourceTemplate } from "./mcp/types/index.js";

// Auth provider factory
export { createOAuthProvider, LoginDeniedError } from "./server/auth/index.js";
// Client keys (private_key_jwt) and DPoP for resource servers with their own token verifier
export {
  parsePublicKeys,
  createDpopVerifier,
  boundKeyOf,
  InvalidDpopProofError,
  UseDpopNonceError,
} from "./server/auth/index.js";
export { fetchOidcDiscovery, getOidcDiscovery, clearOidcDiscoveryCache } from "./server/auth/index.js";

// Browser-based OAuth/OIDC login (interactive, for stdio-mode servers)
export { createBrowserOAuthLogin, deriveServerBaseUrl } from "./server/auth/index.js";
export type {
  BrowserOAuthLogin,
  BrowserOAuthConfig,
  BrowserOAuthResult,
  BrowserOAuthProvider,
} from "./server/auth/index.js";

// Session-auth binding (typed extra + identity-scoped store; stateful & stateless)
export { defineAuthExtra, createIdentityStore, authIdentityKey } from "./server/auth/index.js";
export type {
  AuthExtraBinding,
  HasAuthExtra,
  IdentityStore,
  IdentityStoreOptions,
  AuthIdentitySource,
} from "./server/auth/index.js";

// Declarative OAuth config resolution (generic [auth] section → provider configs)
export { resolveAuthConfig, toOAuthProviderConfigs, toRegisteredClients } from "./server/auth/index.js";
export type { ResolvedAuthConfig, AuthProviderInput, AuthClientInput } from "./server/auth/index.js";

// Audit log (parallel JSON-Lines security/activity trail)
export { logAuditEvent } from "./logger/audit/index.js";
export type { AuditEvent, AuditActor, AuditCategory, AuditOutcome } from "./logger/audit/index.js";

// Auth providers (re-export SDK types for consumer convenience)
export { ProxyOAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/providers/proxyProvider.js";
export type { ProxyOptions, ProxyEndpoints } from "@modelcontextprotocol/sdk/server/auth/providers/proxyProvider.js";

// Auth context
export { createAuthContext, ANONYMOUS_AUTH } from "./server/auth/index.js";

// Auth guards
export { requireAuth, requireScope, requireScopes, hasScope, hasAllScopes, hasAnyScope } from "./server/auth/index.js";

// Auth middleware
export { createAuthMiddleware, extractBearerToken } from "./server/middleware/index.js";
export type {
  AuthMiddlewareOptions,
  AuthTokenSource,
  AuthEnforcement,
  DpopResourceOptions,
} from "./server/middleware/index.js";

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

// --- Auth types ---
export type {
  AuthInfo,
  AuthContext,
  OAuthServerProvider,
  TokenVerifier,
  AuthProvider,
  AuthenticatedExtra,
  AuthOptions,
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
  ClientAssertionSupport,
  DpopSupport,
  PublicJwk,
  DpopVerifier,
  DpopVerifierOptions,
  DpopProofContext,
  SenderConstrainedAuthInfo,
  RequestAuthenticator,
  OidcDiscoveryDocument,
  OidcDiscoveryOptions,
  LoginPageRenderer,
  SelectableProvider,
  LocalLoginForm,
  LoginMethodDescriptor,
} from "./server/auth/index.js";

// --- Server creation ---
export type { CreateServerOptions, CreateServerResult, ServerBuilder } from "./server/index.js";

// --- Server configuration & lifecycle ---
export type {
  TransportMode,
  BaseHttpTransportOptions,
  StdioTransportOptions,
  HttpTransportOptions,
  HttpsTransportOptions,
  TlsConfig,
  TransportOptions,
  ServerCapabilities,
  ReadinessConfig,
  SessionConfigOptions,
  ServerOptions,
  ServerInstance,
  ServerLifecycleHooks,
  ShutdownConfig,
} from "./server/index.js";

// --- Server identity: icons (SDK types) ---
export type { Icon, Icons } from "@modelcontextprotocol/sdk/types.js";

// --- MCP protocol definitions ---
export type {
  // Completions
  CompletionResult,
  CompletionCallback,
  // Tools
  ToolAnnotations,
  ToolDefinition,
  ToolProvider,
  ToolResultFor,
  StructuredToolResult,
  ToolErrorResult,
  // Resources
  BaseResourceDefinition,
  ResourceStaticDefinition,
  ResourceTemplateDefinition,
  ResourceDefinition,
  ResourceContext,
  ResourceReadResult,
  ResourceReadReturn,
  TextResourceContent,
  BlobResourceContent,
  ResourceContent,
  ResourceProvider,
  // Prompts
  PromptRole,
  PromptMessage,
  PromptDefinition,
  PromptProvider,
  // Apps
  AppResourceDefinition,
  AppDefinition,
  // Tasks
  TaskSupport,
  TaskToolHandler,
  TaskToolDefinition,
  TaskToolProvider,
} from "./mcp/types/index.js";

// Per-tool-call context accessor — reads current ToolContext from AsyncLocalStorage
export { getCurrentToolContext } from "./mcp/current-tool-context.js";

// User confirmation via MCP Elicitation (double opt-in confirm prompt)
export { elicitConfirmation } from "./mcp/elicit-confirmation.js";
export type { ElicitConfirmationOptions, ElicitConfirmationOutcome } from "./mcp/elicit-confirmation.js";

// --- Tool context & protocol handlers ---
export type {
  ToolContext,
  TaskCreateContext,
  TaskOperationContext,
  ProgressData,
  ProgressReporter,
  PingHandler,
  HandlersConfig,
} from "./mcp/types/index.js";

// --- Response types ---
export type {
  ToolResponse,
  ContentAudience,
  ContentAnnotations,
  ResourceLinkSpec,
  ResponseOptions,
  TextResponseOptions,
  JsonResponseOptions,
  ErrorResponseOptions,
  ImageMimeType,
  ImageResponseOptions,
  AudioMimeType,
  AudioResponseOptions,
} from "./mcp/types/index.js";

// --- EventStore (interface from the SDK; implementation is the framework's own) ---
export type { EventStore, EventId, StreamId } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
export { createInMemoryEventStore } from "./server/transport/index.js";
export type { InMemoryEventStoreOptions, InMemoryEventStoreResult } from "./server/transport/index.js";

// --- Server→Client request types (SDK re-exports for Sampling, Roots, Elicitation) ---
export type {
  CreateMessageRequest,
  CreateMessageResult,
  CreateMessageRequestParams,
  CreateMessageRequestParamsBase,
  SamplingMessage,
  Root,
  ListRootsResult,
  ElicitRequestFormParams,
  ElicitRequestURLParams,
  ElicitResult,
  ServerNotification,
} from "@modelcontextprotocol/sdk/types.js";

// ═══════════════════════════════════════════════════════════════════════════════
// REGISTRIES
// ═══════════════════════════════════════════════════════════════════════════════

export {
  ToolRegistry,
  ResourceRegistry,
  PromptRegistry,
  globalToolRegistry,
  globalResourceRegistry,
  globalPromptRegistry,
  resolveScrubConfig,
} from "./mcp/capabilities/registry/index.js";

export type { RegistryItem, ScrubToolResultsConfig } from "./mcp/capabilities/registry/index.js";

// ═══════════════════════════════════════════════════════════════════════════════
// INFRASTRUCTURE — Logger
// ═══════════════════════════════════════════════════════════════════════════════

export { Logger, logger, configureLogger, getLoggerConfig } from "./logger/index.js";

export type { LogLevel, LoggerInterface, LoggerConfig } from "./logger/index.js";

// ═══════════════════════════════════════════════════════════════════════════════
// INFRASTRUCTURE — Errors
// ═══════════════════════════════════════════════════════════════════════════════

export {
  AppError,
  McpProtocolError,
  SessionError,
  TransportError,
  ValidationError,
  ConfigurationError,
  InternalError,
  RegistryError,
  OperationError,
  OperationCancelledError,
  AuthenticationError,
  AuthorizationError,
  FrameworkErrorFactory,
} from "./errors/index.js";

export type {
  ErrorCodeType,
  BaseErrorOptions,
  ValidationErrorOptions,
  ValidationIssue,
  SerializedError,
  FrameworkErrorFactoryType,
} from "./errors/index.js";

// ═══════════════════════════════════════════════════════════════════════════════
// INFRASTRUCTURE — Config
// ═══════════════════════════════════════════════════════════════════════════════

export { getFrameworkConfig, registerConfigSection, getAppConfig } from "./config/index.js";

export type { FrameworkEnvConfig, ConfigConstraintViolation } from "./config/index.js";

// ═══════════════════════════════════════════════════════════════════════════════
// INFRASTRUCTURE — Telemetry
// ═══════════════════════════════════════════════════════════════════════════════

export {
  initializeTelemetry,
  shutdownTelemetry,
  isTelemetryEnabled,
  getTracer,
  withSpan,
  withSpanSync,
  MCP_ATTRIBUTES,
} from "./telemetry/index.js";

export type { TelemetryConfig, SpanOptions, ServerMetrics, ServerStats } from "./telemetry/index.js";

// ═══════════════════════════════════════════════════════════════════════════════
// UTILITIES
// ═══════════════════════════════════════════════════════════════════════════════

export {
  parseEnvBoolean,
  booleanFromEnv,
  optionalBooleanFromEnv,
  getEnvString,
  getEnvOptional,
  interpolate,
  type MessageParams,
  durationSchema,
} from "./utils/index.js";

export { iconFromFile } from "./mcp/icon.js";
