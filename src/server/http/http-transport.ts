/**
 * HTTP Transport
 *
 * Starts an HTTP or HTTPS server from a configured Express application.
 * Returns a lightweight TransportHandle for shutdown and info queries.
 *
 * @module server/http/http-transport
 */

import type { Server } from "node:http";
import type { Application } from "express";

import type { TransportHandle, TransportInfo } from "../transport/types.js";
import type { HttpTransportOptions, HttpsTransportOptions } from "../server-options.js";
import { startHttpServer, startHttpsServer } from "./http-server.js";
import { logger as baseLogger } from "../../logger/index.js";
import { TRANSPORT_LOG_COMPONENTS } from "../transport/constants.js";
import { getFrameworkConfig } from "../../config/index.js";
import { resolveTlsConfig } from "../../config/env.js";
import { ConfigurationError } from "../../errors/index.js";

const logger = baseLogger.child({
  component: TRANSPORT_LOG_COMPONENTS.HTTP_SERVER,
});

const LogMessages = {
  TRANSPORT_STARTING: "Starting %s transport...",
  SERVER_CLOSED: "HTTP server closed",
  SHUTDOWN_ERROR: "Error during HTTP server shutdown: %s",
} as const;

/**
 * Grace window for in-flight HTTP requests to finish during shutdown before their sockets
 * are force-closed. Bounded so a stuck request can't hang the process; the outer
 * server-instance shutdown timeout is the ultimate backstop.
 */
const SHUTDOWN_DRAIN_MS = 3000;

// ============================================================================
// Options
// ============================================================================

/**
 * Options for starting the HTTP transport.
 *
 * Accepts the narrowed discriminated union member directly.
 */
export interface HttpTransportStartOptions {
  /** The HTTP or HTTPS transport configuration from the discriminated union */
  readonly transport: HttpTransportOptions | HttpsTransportOptions;
}

// ============================================================================
// Calls In Flight
// ============================================================================

/**
 * Counts the requests a shutdown should wait for. A GET is left out: it is an event stream that
 * stays open until its session closes, or something too short to matter.
 */
function trackCallsInFlight(server: Server): { settled(timeoutMs: number): Promise<void> } {
  let inFlight = 0;
  let onSettled: (() => void) | undefined;

  server.on("request", (req, res) => {
    if (req.method === "GET") return;
    inFlight++;
    res.once("close", () => {
      inFlight--;
      if (inFlight === 0) onSettled?.();
    });
  });

  return {
    settled: (timeoutMs) =>
      new Promise((resolve) => {
        if (inFlight === 0) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref();
        onSettled = () => {
          clearTimeout(timer);
          resolve();
        };
      }),
  };
}

// ============================================================================
// HTTP Transport Function
// ============================================================================

/**
 * Starts an HTTP or HTTPS transport server.
 *
 * Creates and starts the appropriate server:
 * - HTTP mode: Plain HTTP server (development, behind reverse proxy)
 * - HTTPS mode: HTTPS server with TLS (direct TLS termination)
 *
 * @param app - Configured Express application
 * @param options - Transport configuration
 * @returns TransportHandle for shutdown and runtime info
 */
export async function startHttpTransport(
  app: Application,
  options: HttpTransportStartOptions,
): Promise<TransportHandle> {
  const startedAt = new Date();
  const { transport } = options;
  const useTls = transport.mode === "https";

  logger.debug(LogMessages.TRANSPORT_STARTING, useTls ? "HTTPS" : "HTTP");

  const serverOptions = {
    port: transport.port,
    bindHost: transport.host,
  };

  let server: Server;

  if (useTls) {
    const tls = resolveTlsConfig(getFrameworkConfig());
    if (!tls) {
      // validateConfigConstraints() refuses HTTPS without both paths long before this point
      throw ConfigurationError.missingEnvVar("MCP_TLS_CERT_PATH, MCP_TLS_KEY_PATH");
    }
    server = await startHttpsServer(app, { ...serverOptions, tls });
  } else {
    server = await startHttpServer(app, serverOptions);
  }

  const calls = trackCallsInFlight(server);
  let closed: Promise<void> | undefined;

  // server.close() stops accepting new connections and resolves once all active requests have
  // finished, which an open event stream never does on its own.
  const stopAccepting = (): Promise<void> => {
    closed ??= new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          logger.error(LogMessages.SHUTDOWN_ERROR, err.message);
          reject(err);
        } else {
          logger.info(LogMessages.SERVER_CLOSED);
          resolve();
        }
      });
    });
    // Keep-alive sockets with no request in flight would otherwise hold close() until they time out.
    server.closeIdleConnections();
    return closed;
  };

  return {
    async drain(): Promise<void> {
      // Failures surface in shutdown(), which waits on the same promise.
      stopAccepting().catch(() => {});
      await calls.settled(SHUTDOWN_DRAIN_MS);
    },

    async shutdown(): Promise<void> {
      // Sessions are closed by now, and with them the event streams. A bounded grace timer then
      // force-closes what is still open, so a stuck socket cannot hang shutdown indefinitely.
      const forceTimer = setTimeout(() => server.closeAllConnections(), SHUTDOWN_DRAIN_MS);
      forceTimer.unref();

      try {
        await stopAccepting();
      } finally {
        clearTimeout(forceTimer);
      }
    },

    info(): TransportInfo {
      return {
        state: "running",
        startedAt,
        mode: transport.mode,
        host: transport.host,
        port: transport.port,
      };
    },
  };
}
