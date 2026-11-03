/**
 * Transport Context Types
 *
 * Transport-layer concerns for MCP sessions: connection details and transport
 * type discrimination.
 *
 * @module server/transport/transport-context
 */

import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

// ============================================================================
// Transport Types
// ============================================================================

/**
 * Supported transport types in the framework.
 */
export type TransportType = "http" | "https" | "sse" | "stdio";

// ============================================================================
// Transport Context
// ============================================================================

/**
 * Transport-specific context containing connection details.
 *
 * Encapsulates all transport-layer concerns:
 * - The actual MCP transport instance
 * - Transport type for runtime discrimination
 */
export interface TransportContext {
  /** Discriminator for transport type */
  readonly type: TransportType;

  /** MCP SDK transport instance */
  readonly instance: Transport;
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Factory to create transport context from transport instance.
 */
export function createTransportContext(type: TransportType, transport: Transport): TransportContext {
  return { type, instance: transport };
}
