/**
 * Base Registry
 *
 * Generic abstract base class for MCP registries (Tools, Resources, Prompts).
 * Extracts common functionality to reduce code duplication.
 *
 * @module mcp/capabilities/registry/base-registry
 */

import { logger as baseLogger } from "../../../logger/index.js";
import type { Logger, SecretScrubber } from "../../../logger/index.js";
import { AppError, RegistryError } from "../../../errors/index.js";

// ============================================================================
// Logger
// ============================================================================

const LOG_COMPONENT = "registry";

const LogMessages = {
  REGISTERED: "%s registered: %s",
  REPLACED: "%s replaced: %s",
  CLEARED: "%s registry cleared (%d item(s) removed)",
} as const;

const logger = baseLogger.child({ component: LOG_COMPONENT });

// ============================================================================
// Registry Item Interface
// ============================================================================

/**
 * Minimum interface for items that can be registered.
 */
export interface RegistryItem {
  readonly name: string;
}

// ============================================================================
// Shared SDK Binding Options
// ============================================================================

/**
 * Options common to every registry's `bindToSdk()`.
 * @internal
 */
export interface BindOptions {
  readonly logger: Logger;
  /**
   * Scopes granted to anonymous requests. When set, a request with no `authInfo`
   * is scope-checked against these instead of bypassing enforcement. See
   * `ServerOptions.anonymousScopes`.
   */
  readonly anonymousScopes?: readonly string[] | undefined;
}

/**
 * Bind options for registries whose results or thrown errors pass the central
 * secret-redaction boundary (tools, task tools, resources, prompts).
 * @internal
 */
export interface ScrubbingBindOptions extends BindOptions {
  /**
   * When set, bound output is scrubbed for secrets before it returns to the
   * SDK (see `scrubCallToolResult` / `scrubByMimeType`). `undefined` disables
   * scrubbing for this registry.
   */
  readonly resultScrubber?: SecretScrubber | undefined;
}

// ============================================================================
// Protocol Errors
// ============================================================================

/**
 * Lets an {@link AppError} leaving an SDK callback keep its JSON-RPC code. The SDK reads `error.code`
 * and falls back to -32603 unless it is an integer, and `AppError.code` is a string. Not an `McpError`:
 * its message carries an "MCP error" prefix, which the client would add a second time.
 *
 * Only for capabilities that answer with a protocol error. A tool's error becomes `isError` text.
 * @internal
 */
export function withProtocolErrors<TArgs extends unknown[], TResult>(
  callback: (...args: TArgs) => Promise<TResult>,
): (...args: TArgs) => Promise<TResult> {
  return async (...args) => {
    try {
      return await callback(...args);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      throw Object.assign(new Error(error.message, { cause: error }), { code: error.mcpCode });
    }
  };
}

// ============================================================================
// Base Registry Class
// ============================================================================

/**
 * Abstract base class for MCP registries.
 *
 * Provides common functionality:
 * - Registration (with duplicate checking)
 * - Lookup by name
 * - Iteration and size
 * - Clear/unregister operations
 *
 * @typeParam T - The item type (must have a `name` property)
 *
 * @example
 * ```typescript
 * class ToolRegistry extends BaseRegistry<Tool> {
 *   // Add tool-specific methods here
 * }
 * ```
 */
export abstract class BaseRegistry<T extends RegistryItem> {
  /** Internal storage */
  protected readonly items = new Map<string, T>();

  // ──────────────────────────────────────────────────────────────────────────
  // Registration
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Register a new item. Throws if name already exists.
   *
   * @param item - Item to register
   * @throws If an item with the same name is already registered
   */
  register(item: T): void {
    if (this.items.has(item.name)) {
      throw RegistryError.duplicate(this.itemTypeName, item.name);
    }
    this.items.set(item.name, item);
    logger.trace(LogMessages.REGISTERED, this.itemTypeName, item.name);
  }

  /**
   * Register or replace an existing item.
   *
   * @param item - Item to register/replace
   * @returns true if replaced, false if new
   */
  registerOrReplace(item: T): boolean {
    const existed = this.items.has(item.name);
    this.items.set(item.name, item);
    if (existed) {
      logger.trace(LogMessages.REPLACED, this.itemTypeName, item.name);
    } else {
      logger.trace(LogMessages.REGISTERED, this.itemTypeName, item.name);
    }
    return existed;
  }

  /**
   * Register a definition built by a generic factory (`defineTool()`, `defineTask()`, `definePrompt()`).
   *
   * A definition is invariant in its generics: they appear in both covariant (schema) and
   * contravariant (handler parameter) positions, so a typed definition does not fit the erased
   * type the registry stores. That is safe because the SDK validates input against the schema at
   * runtime before a handler is invoked.
   *
   * @internal
   */
  registerFromFactory(item: RegistryItem): boolean {
    // @type-variance — Generic input/output erased for homogeneous storage; SDK validates at runtime
    return this.registerOrReplace(item as T);
  }

  /**
   * Unregister an item by name.
   *
   * @param name - Name of the item to remove
   * @returns true if removed, false if not found
   */
  unregister(name: string): boolean {
    return this.items.delete(name);
  }

  /**
   * Clear all items from the registry.
   */
  clear(): void {
    const count = this.items.size;
    this.items.clear();
    if (count > 0) {
      logger.trace(LogMessages.CLEARED, this.itemTypeName, count);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Lookup
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Get an item by name.
   *
   * @param name - Name of the item
   * @returns The item or undefined
   */
  get(name: string): T | undefined {
    return this.items.get(name);
  }

  /**
   * Check if an item exists.
   *
   * @param name - Name to check
   * @returns true if exists
   */
  has(name: string): boolean {
    return this.items.has(name);
  }

  /**
   * Get all registered items.
   *
   * @returns Readonly array of all items
   */
  getAll(): ReadonlyArray<T> {
    return Array.from(this.items.values());
  }

  /**
   * Number of registered items.
   */
  get size(): number {
    return this.items.size;
  }

  /**
   * Iterate over all items.
   */
  [Symbol.iterator](): Iterator<T> {
    return this.items.values();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Abstract / Override
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Human-readable name for error messages (e.g., "Tool", "Resource").
   * Override in subclasses.
   */
  protected get itemTypeName(): string {
    return "Item";
  }
}
