/**
 * Session Housekeeper
 *
 * Background task manager for session maintenance.
 * Handles periodic cleanup of expired sessions.
 *
 * Contains NO CRUD logic — session operations are delegated to SessionStore.
 *
 * @module server/session/session-housekeeper
 */

import { logger as baseLogger } from "../../logger/index.js";

import { SESSION_STATES, SESSION_CLOSE_REASONS } from "./session.js";
import type { SessionCloseReason } from "./session.js";
import type { SessionStore } from "./session-store.js";

/**
 * Callback for the Housekeeper to request session closure.
 * Implemented by SessionManager which owns the full teardown lifecycle.
 * Returns void or Promise<void> to support async teardown.
 */
export type CloseSessionCallback = (sessionId: string, reason: SessionCloseReason) => void | Promise<void>;

// ============================================================================
// Configuration
// ============================================================================

/**
 * Configuration for the session housekeeper.
 */
export interface HousekeeperConfig {
  /** Session idle timeout in milliseconds (0 = sessions never expire) */
  readonly timeoutMs: number;

  /** Cleanup interval in milliseconds (0 = disabled) */
  readonly cleanupIntervalMs: number;
}

// ============================================================================
// Constants
// ============================================================================

const LOG_COMPONENT = "session-housekeeper";

const LogMessages = {
  STARTED: "Housekeeper started (timeout=%dmin, cleanup=%ds)",
  SESSION_EXPIRED: "Session expired: %s (idle=%dms)",
  SESSION_CLOSE_ERROR: "Error closing session %s during %s: %s",
  CLEANUP_CYCLE: "Cleanup cycle: expired=%d remaining=%d",
  DISPOSED: "Housekeeper disposed",
} as const;

const logger = baseLogger.child({ component: LOG_COMPONENT });

// ============================================================================
// Session Housekeeper
// ============================================================================

/**
 * Manages periodic background tasks for session maintenance.
 *
 * Responsibilities:
 * - Cleanup expired (idle) sessions at regular intervals
 *
 * The timer is configured at construction and uses `.unref()` to
 * not prevent Node.js process exit.
 *
 * For stdio mode, pass `cleanupIntervalMs: 0` to disable it. With `timeoutMs: 0` there is
 * nothing to expire, so no timer is started either.
 *
 * @example
 * ```typescript
 * const housekeeper = new SessionHousekeeper(store, {
 *   timeoutMs: 30 * 60_000,
 *   cleanupIntervalMs: 60_000,
 * });
 *
 * // Later during shutdown:
 * housekeeper.dispose();
 * ```
 */
export class SessionHousekeeper {
  /** Cleanup interval timer */
  private cleanupInterval: NodeJS.Timeout | null = null;

  /** Whether the housekeeper is stopped */
  private disposed = false;

  constructor(
    private readonly store: SessionStore,
    private readonly config: HousekeeperConfig,
    private readonly onCloseSession: CloseSessionCallback,
  ) {
    this.startTimers();

    logger.trace(
      LogMessages.STARTED,
      Math.round(this.config.timeoutMs / 60000),
      Math.round(this.config.cleanupIntervalMs / 1000),
    );
  }

  /**
   * Stops all background timers and marks as disposed.
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.disposed = true;

    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }

    logger.trace(LogMessages.DISPOSED);
  }

  // ==========================================================================
  // Timer Management
  // ==========================================================================

  /**
   * Starts the cleanup interval timer.
   *
   * Only started when the interval and the timeout are both > 0, which allows stdio mode and
   * `MCP_SESSION_TIMEOUT=0` to skip it.
   * The timer uses .unref() to not prevent Node.js process exit.
   */
  private startTimers(): void {
    if (this.config.cleanupIntervalMs > 0 && this.config.timeoutMs > 0) {
      this.cleanupInterval = setInterval(() => {
        void this.runCleanupCycle();
      }, this.config.cleanupIntervalMs);
      this.cleanupInterval.unref();
    }
  }

  // ==========================================================================
  // Cleanup Cycle
  // ==========================================================================

  /**
   * Runs a cleanup cycle to remove expired sessions.
   *
   * Iterates all sessions and closes those that have been idle longer than the configured
   * timeout. A session with a request open is not idle: a call can run for longer than the
   * timeout, and a client may do nothing but listen on an event stream.
   */
  private async runCleanupCycle(): Promise<void> {
    if (this.disposed) {
      return;
    }

    const now = Date.now();
    const expiredIds: string[] = [];

    this.store.forEach((session) => {
      if (session.state !== SESSION_STATES.ACTIVE || session.metadata.openRequests > 0) {
        return;
      }

      const idleTime = now - session.metadata.lastActivityAt.getTime();
      if (idleTime > this.config.timeoutMs) {
        expiredIds.push(session.id);
        logger.debug(LogMessages.SESSION_EXPIRED, session.id, idleTime);
      }
    });

    const results = await Promise.allSettled(
      expiredIds.map((sessionId) => Promise.resolve(this.onCloseSession(sessionId, SESSION_CLOSE_REASONS.TIMEOUT))),
    );

    for (let i = 0; i < results.length; i++) {
      if (results[i]?.status === "rejected") {
        // @ts-limitation — TS narrows status to 'rejected' but not the union discriminant on results[i]
        const reason = (results[i] as PromiseRejectedResult).reason;
        logger.warn(LogMessages.SESSION_CLOSE_ERROR, expiredIds[i], "cleanup", String(reason));
      }
    }

    if (expiredIds.length > 0) {
      logger.trace(LogMessages.CLEANUP_CYCLE, expiredIds.length, this.store.size);
    }
  }
}
