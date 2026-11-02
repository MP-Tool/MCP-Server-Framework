/**
 * System Error Classes
 *
 * Errors related to internal system failures:
 * - InternalError: Unexpected internal errors
 * - RegistryError: Tool/resource registry errors
 *
 * @module errors/categories/system
 */

import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { AppError, ErrorCodes, JsonRpcErrorCode } from "../core/index.js";
import type { BaseErrorOptions } from "../core/index.js";
import { errorMessage } from "../../utils/error-helpers.js";

// ============================================================================
// Internal Error
// ============================================================================

/**
 * Error for unexpected internal failures.
 *
 * Use this for errors that shouldn't happen in normal operation
 * and indicate bugs or system failures.
 *
 * @example
 * ```typescript
 * throw new InternalError('Unexpected state in request handler');
 *
 * // Wrap unexpected errors
 * catch (err) {
 *   throw InternalError.wrap(err, 'Failed to process request');
 * }
 * ```
 */
export class InternalError extends AppError {
  constructor(message: string, options: Omit<BaseErrorOptions, "code"> = {}) {
    super(message, {
      code: ErrorCodes.INTERNAL_ERROR,
      statusCode: 500,
      mcpCode: ErrorCode.InternalError,
      cause: options.cause,
      recoveryHint: options.recoveryHint || "This is an internal error. Please try again or contact support.",
      context: options.context,
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Factory Methods
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Wrap an unknown error in an InternalError.
   */
  static wrap(error: unknown, context?: string): InternalError {
    const message = context
      ? `${context}: ${errorMessage(error)}`
      : error instanceof Error
        ? error.message
        : String(error);

    return new InternalError(message, {
      cause: error instanceof Error ? error : undefined,
    });
  }

  /**
   * Create an InternalError for an unexpected state.
   */
  static unexpectedState(description: string): InternalError {
    return new InternalError(`Unexpected state: ${description}`, {
      recoveryHint: "This indicates a bug. Please report this issue.",
    });
  }

  /**
   * Create an InternalError for missing implementation.
   */
  static notImplemented(feature: string): InternalError {
    return new InternalError(`Feature '${feature}' is not implemented`, {
      recoveryHint: `The feature '${feature}' is not yet implemented.`,
    });
  }
}

// ============================================================================
// Registry Error
// ============================================================================

/**
 * Error for tool/resource registry operations.
 *
 * Used when registering, unregistering, or looking up
 * tools and resources fails.
 *
 * @example
 * ```typescript
 * throw RegistryError.toolNotFound('unknown_tool');
 * throw RegistryError.duplicateTool('existing_tool');
 * ```
 */
export class RegistryError extends AppError {
  /** The type of registry item (tool, resource, prompt) */
  readonly itemType: "tool" | "resource" | "prompt";

  /** The name of the item */
  readonly itemName: string;

  constructor(
    message: string,
    itemType: "tool" | "resource" | "prompt",
    itemName: string,
    options: Omit<BaseErrorOptions, "code"> = {},
  ) {
    super(message, {
      code: ErrorCodes.REGISTRY_ERROR,
      statusCode: 404, // Usually not found
      // @sdk-constraint — the SDK's ErrorCode enum has no member for -32002, which MCP assigns to a
      // missing resource
      mcpCode: itemType === "resource" ? (JsonRpcErrorCode.RESOURCE_NOT_FOUND as ErrorCode) : ErrorCode.MethodNotFound,
      cause: options.cause,
      recoveryHint: options.recoveryHint,
      context: {
        ...options.context,
        itemType,
        itemName,
      },
    });

    this.itemType = itemType;
    this.itemName = itemName;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Tool Factory Methods
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create a RegistryError for a tool not found.
   */
  static toolNotFound(name: string): RegistryError {
    return new RegistryError(`Tool '${name}' not found`, "tool", name, {
      recoveryHint: `Check the tool name '${name}' is correct. Use tools/list to see available tools.`,
    });
  }

  /**
   * Create a RegistryError for duplicate tool registration.
   */
  static duplicateTool(name: string): RegistryError {
    return new RegistryError(`Tool '${name}' is already registered`, "tool", name, {
      recoveryHint: `Tool '${name}' is already registered. Use a different name.`,
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Resource Factory Methods
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create a RegistryError for a resource not found.
   */
  static resourceNotFound(name: string): RegistryError {
    return new RegistryError(`Resource '${name}' not found`, "resource", name, {
      recoveryHint: `Check the resource URI '${name}' is correct. Use resources/list to see available resources.`,
    });
  }

  /**
   * Create a RegistryError for duplicate resource registration.
   */
  static duplicateResource(name: string): RegistryError {
    return new RegistryError(`Resource '${name}' is already registered`, "resource", name, {
      recoveryHint: `Resource '${name}' is already registered. Use a different URI.`,
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Prompt Factory Methods
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create a RegistryError for a prompt not found.
   */
  static promptNotFound(name: string): RegistryError {
    return new RegistryError(`Prompt '${name}' not found`, "prompt", name, {
      recoveryHint: `Check the prompt name '${name}' is correct. Use prompts/list to see available prompts.`,
    });
  }

  /**
   * Create a RegistryError for duplicate prompt registration.
   */
  static duplicatePrompt(name: string): RegistryError {
    return new RegistryError(`Prompt '${name}' is already registered`, "prompt", name, {
      recoveryHint: `Prompt '${name}' is already registered. Use a different name.`,
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Generic Factory Methods
  // ─────────────────────────────────────────────────────────────────────────

  /** @internal Mapping for valid registry item types — eliminates type assertion */
  private static readonly TYPE_MAP: Readonly<Record<string, "tool" | "resource" | "prompt">> = {
    tool: "tool",
    resource: "resource",
    prompt: "prompt",
  };

  /**
   * Create a RegistryError for a generic duplicate registration.
   *
   * @param itemType - The type of item (e.g., 'Tool', 'Resource', 'Prompt')
   * @param itemName - The name of the item
   */
  static duplicate(itemType: string, itemName: string): RegistryError {
    const normalizedType = RegistryError.TYPE_MAP[itemType.toLowerCase()] ?? "tool";
    return new RegistryError(`${itemType} '${itemName}' is already registered`, normalizedType, itemName, {
      recoveryHint: `${itemType} '${itemName}' is already registered. Use a different name.`,
    });
  }
}
