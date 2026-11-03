/**
 * Session Manager
 *
 * Facade over SessionStore (CRUD) and SessionHousekeeper (timers).
 * Provides the unified SessionManager interface to consumers.
 *
 * The SessionManager interface is the public contract — consumers
 * never interact with Store or Housekeeper directly.
 *
 * @module server/session/session-manager
 */

import { getFrameworkConfig } from "../../config/index.js";
import { resolveSessionLimits } from "../../config/env.js";
import { logger as baseLogger } from "../../logger/index.js";
import { mcpLogger } from "../../logger/mcp-logger.js";

import type { TransportType } from "../transport/transport-context.js";
import type { Session, ReadonlySession, SessionCloseReason, CreateSessionOptions } from "./session.js";
import type { AuthContext } from "../auth/auth-context.js";
import { getServerMetrics } from "../../telemetry/metrics.js";
import { auditActor, logAuditEvent } from "../../logger/audit/index.js";
import { authIdentityKey, authUsername } from "../../utils/auth-identity.js";
import { InMemorySessionStore } from "./in-memory-store.js";
import type { SessionStore, SessionStats } from "./session-store.js";
import { SessionHousekeeper } from "./session-housekeeper.js";
import { SESSION_CLOSE_REASONS, SESSION_STATES } from "./session.js";
import { errorMessage } from "../../utils/error-helpers.js";

// ============================================================================
// Session Configuration
// ============================================================================

/**
 * Configuration for session management.
 */
export interface SessionConfig {
  /** Session timeout in milliseconds (default: 30 minutes) */
  readonly timeoutMs: number;

  /** Cleanup interval in milliseconds (default: 60 seconds) */
  readonly cleanupIntervalMs: number;

  /** Maximum total concurrent sessions across all transports (default: 200) */
  readonly maxSessions: number;

  /** Max concurrent sessions of one authenticated principal */
  readonly maxSessionsPerPrincipal: number;

  /** Maximum concurrent Streamable HTTP sessions (default: 100) */
  readonly maxStreamableHttpSessions: number;

  /** Maximum concurrent SSE sessions (default: 50) */
  readonly maxSseSessions: number;
}

/**
 * Partial config for user overrides.
 */
export type SessionConfigInput = Partial<SessionConfig> & {
  /** Optional lifecycle hooks for client connect/disconnect events */
  readonly lifecycle?: SessionLifecycleHooks | undefined;

  /**
   * Custom session store implementation.
   *
   * When provided, replaces the built-in {@link InMemorySessionStore}.
   * Useful for horizontal scaling with Redis, PostgreSQL, or another
   * shared backend.
   *
   * The store must implement the {@link SessionStore} interface.
   */
  readonly store?: SessionStore | undefined;
};

/**
 * Lifecycle hooks for session-level events.
 *
 * These hooks are called by the SessionManager when sessions are
 * created or closed, enabling connection tracking in consumer code.
 */
export interface SessionLifecycleHooks {
  /** Called after a new session is successfully created */
  readonly onClientConnected?: ((sessionId: string, auth?: AuthContext) => void | Promise<void>) | undefined;
  /** Called after a session is closed and cleaned up */
  readonly onClientDisconnected?: ((sessionId: string) => void | Promise<void>) | undefined;
}

// ============================================================================
// Session Manager Interface
// ============================================================================

// Re-export SessionStats from the store (keeps the public API unchanged)
export type { SessionStats } from "./session-store.js";

/**
 * Interface for managing sessions.
 *
 * Provides unified session lifecycle management for all transport types.
 * Supports automatic cleanup and broadcasting.
 */
export interface SessionManager {
  /** Number of active sessions */
  readonly size: number;

  /** Current statistics */
  readonly stats: SessionStats;

  /** Whether shutdown has begun, see {@link stopAccepting}. */
  readonly isClosing: boolean;

  /**
   * Creates and registers a new session.
   *
   * @param options - Session creation options
   * @returns The created session, or undefined if at capacity
   */
  create(options: CreateSessionOptions): Session | undefined;

  /**
   * Gets a session by ID.
   * Does NOT update activity time (use touch() for that).
   *
   * @param sessionId - Session identifier
   * @returns The session if found and active
   */
  get(sessionId: string): Session | undefined;

  /**
   * Checks if a session exists and is active.
   *
   * @param sessionId - Session identifier
   */
  has(sessionId: string): boolean;

  /**
   * Updates the last activity time for a session.
   *
   * @param sessionId - Session identifier
   * @returns true if session was touched
   */
  touch(sessionId: string): boolean;

  /**
   * Refuses new sessions from now on, for a shutdown. Existing sessions keep working until they
   * are closed.
   */
  stopAccepting(): void;

  /**
   * Checks if there's capacity for new sessions.
   */
  hasCapacity(): boolean;

  /**
   * Checks if there's capacity for a specific transport type.
   * Enforces per-transport limits (e.g., maxStreamableHttpSessions, maxSseSessions).
   *
   * @param transportType - The transport type to check capacity for
   */
  hasCapacityForTransport(transportType: TransportType): boolean;

  /**
   * Checks if a principal is below its own session limit.
   *
   * @param principal - The principal's id; `undefined` for anonymous access, which has no limit
   */
  hasCapacityForPrincipal(principal: string | undefined): boolean;

  /**
   * Closes and removes a specific session.
   *
   * @param sessionId - Session identifier
   * @param reason - Reason for closure
   */
  close(sessionId: string, reason: SessionCloseReason): Promise<void>;

  /**
   * Closes all sessions during shutdown.
   */
  closeAll(): Promise<void>;

  /**
   * Broadcasts tool list changed notification to all sessions.
   * Called when dynamic tools are added/removed.
   */
  broadcastToolListChanged(): void;

  /**
   * Broadcasts resource list changed notification to all sessions.
   * Called when dynamic resources are added/removed.
   */
  broadcastResourceListChanged(): void;

  /**
   * Broadcasts prompt list changed notification to all sessions.
   * Called when dynamic prompts are added/removed.
   */
  broadcastPromptListChanged(): void;

  /**
   * Sends a resource updated notification to sessions subscribed to the given URI.
   *
   * Only sessions that have called `resources/subscribe` for this URI receive
   * the `notifications/resources/updated` notification.
   */
  broadcastResourceUpdated(uri: string): void;

  /**
   * Iterates over all active sessions.
   *
   * @param callback - Function to call for each session
   */
  forEach(callback: (session: ReadonlySession, sessionId: string) => void): void;

  /**
   * Finds sessions matching a predicate.
   *
   * @param predicate - Filter function
   * @returns Array of matching sessions
   */
  filter(predicate: (session: ReadonlySession) => boolean): ReadonlySession[];

  /**
   * Gets all sessions of a specific transport type.
   *
   * @param type - Transport type to filter by
   */
  getByTransportType(type: TransportType): ReadonlySession[];

  /**
   * Disposes of the manager and stops background tasks.
   */
  dispose(): void;
}

// ============================================================================
// Constants
// ============================================================================

const LOG_COMPONENT = "session-manager";

const LogMessages = {
  MANAGER_STARTED: "Session manager started (timeout=%dmin, cleanup=%ds)",
  SESSION_PRINCIPAL_LIMIT: "Session limit of a principal reached: %d/%d",
  SESSION_CREATED: "Session created: %s type=%s user=%s (active=%d)",
  SESSION_CAPACITY_FULL: "Session capacity reached — rejecting new session (%d/%d)",
  SESSION_CLOSED: "Session closed: %s reason=%s (active=%d)",
  CLOSING_ALL: "Closing all sessions... (%d active)",
  MANAGER_DISPOSED: "Session manager disposed",
  BROADCAST_TOOL_LIST: "Broadcasting tool list changed to %d session(s)",
  BROADCAST_RESOURCE_LIST: "Broadcasting resource list changed to %d session(s)",
  BROADCAST_PROMPT_LIST: "Broadcasting prompt list changed to %d session(s)",
  TRANSPORT_CLOSE_ERROR: "Error closing transport for session %s",
  SESSION_DISPOSE_ERROR: "Error disposing MCP session %s",
  LIFECYCLE_HOOK_ERROR: "Lifecycle hook %s failed for session %s: %s",
  CLOSE_ALL_COMPLETE: "All sessions closed (%d sessions torn down)",
  SESSION_TRANSPORT_LIMIT: "Session limit reached for transport %s: %d/%d",
} as const;

const logger = baseLogger.child({ component: LOG_COMPONENT });

// ============================================================================
// Default Configuration
// ============================================================================

/**
 * Default session timing values.
 *
 * These are hardcoded defaults — session timing is only configurable
 * via the programmatic API (`SessionConfigOptions`), not via
 * environment variables or config files.
 */
const SESSION_TIMING_DEFAULTS = {
  TIMEOUT_MS: 1_800_000, // 30 minutes
  CLEANUP_INTERVAL_MS: 60_000, // 1 minute
} as const;

/**
 * Creates the default session configuration.
 *
 * Timing values use hardcoded defaults (configurable only programmatically).
 * Session limits are read from `getFrameworkConfig()` which respects all
 * config sources: Zod defaults → .env → env vars → config file → overrides.
 */
function createDefaultConfig(): SessionConfig {
  const config = getFrameworkConfig();
  return {
    timeoutMs: SESSION_TIMING_DEFAULTS.TIMEOUT_MS,
    cleanupIntervalMs: SESSION_TIMING_DEFAULTS.CLEANUP_INTERVAL_MS,
    ...resolveSessionLimits(config),
  };
}

// ============================================================================
// Implementation (Facade)
// ============================================================================

/**
 * Facade implementation of SessionManager.
 *
 * Delegates to:
 * - {@link SessionStore} for CRUD operations, queries, and broadcasting
 * - {@link SessionHousekeeper} for background cleanup
 *
 * @example
 * ```typescript
 * // HTTP mode — full background tasks
 * const manager = new SessionManagerImpl();
 *
 * // Stdio mode — no background tasks
 * const manager = new SessionManagerImpl({
 *   cleanupIntervalMs: 0,
 *   maxSessions: 1,
 * });
 * ```
 */
export class SessionManagerImpl implements SessionManager {
  private readonly store: SessionStore;
  private readonly housekeeper: SessionHousekeeper;
  private readonly config: SessionConfig;
  private readonly lifecycle?: SessionLifecycleHooks | undefined;
  private closing = false;

  constructor(config?: SessionConfigInput) {
    const { lifecycle, store, ...configOverrides } = config ?? {};
    const defaults = createDefaultConfig();
    this.config = { ...defaults, ...configOverrides };
    this.lifecycle = lifecycle;

    this.store = store ?? new InMemorySessionStore(this.config.maxSessions);
    this.housekeeper = new SessionHousekeeper(
      this.store,
      {
        timeoutMs: this.config.timeoutMs,
        cleanupIntervalMs: this.config.cleanupIntervalMs,
      },
      (sessionId, reason) => this.close(sessionId, reason),
    );

    logger.trace(
      LogMessages.MANAGER_STARTED,
      Math.round(this.config.timeoutMs / 60000),
      Math.round(this.config.cleanupIntervalMs / 1000),
    );
  }

  // ==========================================================================
  // Delegated Properties
  // ==========================================================================

  get size(): number {
    return this.store.size;
  }

  get stats(): SessionStats {
    return this.store.stats;
  }

  // ==========================================================================
  // Delegated CRUD
  // ==========================================================================

  create(options: CreateSessionOptions): Session | undefined {
    // Check our own limits before delegating to store
    if (
      !this.hasCapacityForTransport(options.transportType) ||
      !this.hasCapacityForPrincipal(authIdentityKey(options.auth))
    ) {
      return undefined;
    }

    const session = this.store.create(options);
    if (session) {
      mcpLogger.addHandler(session.mcpSession);
      getServerMetrics().recordSessionChange(session.transport.type, 1);
      const userLabel = authUsername(session.auth.extra) ?? authIdentityKey(session.auth) ?? "anonymous";
      logger.info(LogMessages.SESSION_CREATED, session.id, session.transport.type, userLabel, this.store.size);
      logAuditEvent({
        category: "session",
        action: "session.open",
        outcome: "info",
        actor: auditActor(session.id, session.auth),
        detail: { transport: session.transport.type },
      });
      void this.invokeLifecycleHook("onClientConnected", session.id, () =>
        this.lifecycle?.onClientConnected?.(session.id, session.auth),
      );
    }
    return session;
  }

  get(sessionId: string): Session | undefined {
    return this.store.get(sessionId);
  }

  has(sessionId: string): boolean {
    return this.store.has(sessionId);
  }

  touch(sessionId: string): boolean {
    return this.store.touch(sessionId);
  }

  hasCapacity(): boolean {
    return this.store.hasCapacity();
  }

  get isClosing(): boolean {
    return this.closing;
  }

  stopAccepting(): void {
    this.closing = true;
  }

  /**
   * Checks if there's capacity for a specific transport type.
   * Enforces global limit (first-come-first-served) and per-transport caps.
   */
  hasCapacityForTransport(transportType: TransportType): boolean {
    if (this.closing) return false;

    // Global limit check — applies to all transport types
    if (!this.store.hasCapacity()) {
      logger.info(LogMessages.SESSION_CAPACITY_FULL, this.store.size, this.config.maxSessions);
      return false;
    }

    // Per-transport limit checks
    if (transportType === "http" || transportType === "https") {
      const count = this.store.getByTransportType("http").length + this.store.getByTransportType("https").length;
      if (count >= this.config.maxStreamableHttpSessions) {
        logger.warn(
          LogMessages.SESSION_TRANSPORT_LIMIT,
          "streamable-http",
          count,
          this.config.maxStreamableHttpSessions,
        );
        return false;
      }
    } else if (transportType === "sse") {
      const count = this.store.getByTransportType("sse").length;
      if (count >= this.config.maxSseSessions) {
        logger.warn(LogMessages.SESSION_TRANSPORT_LIMIT, "sse", count, this.config.maxSseSessions);
        return false;
      }
    }
    // stdio has no per-transport limit
    return true;
  }

  hasCapacityForPrincipal(principal: string | undefined): boolean {
    if (principal === undefined) return true;
    const count = this.store.filter((session) => authIdentityKey(session.auth) === principal).length;
    if (count < this.config.maxSessionsPerPrincipal) return true;
    logger.warn(LogMessages.SESSION_PRINCIPAL_LIMIT, count, this.config.maxSessionsPerPrincipal);
    return false;
  }

  // ==========================================================================
  // Lifecycle (Manager owns I/O teardown)
  // ==========================================================================

  async close(sessionId: string, reason: SessionCloseReason): Promise<void> {
    const session = this.store.remove(sessionId, reason);
    if (!session) {
      return;
    }

    getServerMetrics().recordSessionChange(session.transport.type, -1);
    mcpLogger.removeHandler(session.mcpSession);
    logger.info(LogMessages.SESSION_CLOSED, sessionId, reason, this.store.size);
    this.auditSessionClose(session, reason);

    await this.teardownSession(session);
  }

  async closeAll(): Promise<void> {
    logger.info(LogMessages.CLOSING_ALL, this.store.size);
    const sessions = this.store.removeAll();

    const teardownPromises = sessions.map(async (session) => {
      getServerMetrics().recordSessionChange(session.transport.type, -1);
      mcpLogger.removeHandler(session.mcpSession);
      this.auditSessionClose(session, SESSION_CLOSE_REASONS.SHUTDOWN);
      await this.teardownSession(session);
    });

    await Promise.allSettled(teardownPromises);
    logger.info(LogMessages.CLOSE_ALL_COMPLETE, sessions.length);
  }

  private auditSessionClose(session: Session, reason: SessionCloseReason): void {
    logAuditEvent({
      category: "session",
      action: "session.close",
      outcome: "info",
      actor: auditActor(session.id, session.auth),
      detail: { reason },
    });
  }

  /**
   * Shared per-session teardown: close the transport, dispose the MCP session
   * (each individually guarded), mark closed, fire the disconnect hook.
   */
  private async teardownSession(session: Session): Promise<void> {
    try {
      await session.transport.instance.close();
    } catch (error) {
      logger.warn(LogMessages.TRANSPORT_CLOSE_ERROR, session.id, { error });
    }

    try {
      await session.mcpSession.dispose();
    } catch (error) {
      logger.warn(LogMessages.SESSION_DISPOSE_ERROR, session.id, { error });
    }

    session.state = SESSION_STATES.CLOSED;
    await this.invokeLifecycleHook("onClientDisconnected", session.id, () =>
      this.lifecycle?.onClientDisconnected?.(session.id),
    );
  }

  dispose(): void {
    this.housekeeper.dispose();
    this.store.markShuttingDown();
    logger.trace(LogMessages.MANAGER_DISPOSED);
  }

  // ==========================================================================
  // Delegated Queries
  // ==========================================================================

  forEach(callback: (session: ReadonlySession, sessionId: string) => void): void {
    this.store.forEach(callback);
  }

  filter(predicate: (session: ReadonlySession) => boolean): ReadonlySession[] {
    return this.store.filter(predicate);
  }

  getByTransportType(type: TransportType): ReadonlySession[] {
    return this.store.getByTransportType(type);
  }

  // ==========================================================================
  // Delegated Broadcasting
  // ==========================================================================

  broadcastToolListChanged(): void {
    logger.trace(LogMessages.BROADCAST_TOOL_LIST, this.store.size);
    this.store.broadcastToolListChanged();
  }

  broadcastResourceListChanged(): void {
    logger.trace(LogMessages.BROADCAST_RESOURCE_LIST, this.store.size);
    this.store.broadcastResourceListChanged();
  }

  broadcastPromptListChanged(): void {
    logger.trace(LogMessages.BROADCAST_PROMPT_LIST, this.store.size);
    this.store.broadcastPromptListChanged();
  }

  broadcastResourceUpdated(uri: string): void {
    this.store.broadcastResourceUpdated(uri);
  }

  // ==========================================================================
  // Internal Helpers
  // ==========================================================================

  /**
   * Invokes a lifecycle hook with error logging.
   * Hook errors are logged as warnings but never propagated.
   * Async hooks are awaited so shutdown waits for consumer cleanup.
   */
  private async invokeLifecycleHook(name: string, sessionId: string, fn: () => void | Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      const msg = errorMessage(error);
      logger.warn(LogMessages.LIFECYCLE_HOOK_ERROR, name, sessionId, msg);
    }
  }
}
