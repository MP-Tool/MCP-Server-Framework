/**
 * Framework Errors Module
 *
 * This module provides the error system for the MCP server framework.
 * Application-specific errors should be created in app/errors/ by extending
 * these base classes.
 *
 * @module errors
 *
 * @example
 * ```typescript
 * import { AppError, ValidationError, ErrorCodes } from './errors/index.js';
 *
 * // A named failure
 * throw ValidationError.fieldRequired('name');
 *
 * // A failure of your own
 * throw new ValidationError('Invalid input', { field: 'email' });
 *
 * // Checking error types
 * if (AppError.isAppError(error)) {
 *   console.log(error.code, error.statusCode);
 * }
 * ```
 */

// ─────────────────────────────────────────────────────────────────────────
// Core
// ─────────────────────────────────────────────────────────────────────────

export {
  // Error Codes
  ErrorCodes,
  type ErrorCodeType,
  // HTTP
  HttpStatus,
  // JSON-RPC
  JsonRpcErrorCode,
  createJsonRpcError,
  type JsonRpcErrorCodeType,
  type JsonRpcErrorResponse,
  // Validation
  // Base Error
  AppError,
  // Transport Error Messages
} from "./core/index.js";

export type {
  // Types
  SerializedError,
  BaseErrorOptions,
  ValidationErrorOptions,
  ValidationIssue,
  // Messages
} from "./core/index.js";

// ─────────────────────────────────────────────────────────────────────────
// Error Categories
// ─────────────────────────────────────────────────────────────────────────

export {
  // MCP Protocol
  McpProtocolError,
  SessionError,
  TransportError,
  // Validation
  ValidationError,
  ConfigurationError,
  // System
  InternalError,
  RegistryError,
  // Operation
  OperationError,
  OperationCancelledError,
  // Auth
  AuthenticationError,
  AuthorizationError,
} from "./categories/index.js";
