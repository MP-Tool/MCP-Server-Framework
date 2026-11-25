/**
 * Prompt Registry
 *
 * Global registry for MCP prompts that implements PromptProvider.
 * Extends BaseRegistry for common CRUD operations.
 *
 * The registry is the single authority for prompt definitions:
 * - Storage: CRUD operations via BaseRegistry
 * - SDK Binding: `bindToSdk()` registers prompts with MCP SDK server instances
 *
 * @module mcp/capabilities/registry/prompt-registry
 */

import { completable } from "@modelcontextprotocol/sdk/server/completable.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";

import type { z } from "zod";

import type { PromptDefinition, PromptMessage, PromptProvider, CompletionCallback } from "../../types/index.js";
import type { Logger } from "../../../logger/index.js";
import type { SecretScrubber } from "../../../utils/scrubbing/index.js";
import { MCP_ATTRIBUTES } from "../../../telemetry/index.js";
import { BaseRegistry, withProtocolErrors } from "./base-registry.js";
import type { ScrubbingBindOptions } from "./base-registry.js";
import { scrubTexts, scrubThrownError } from "./result-scrub.js";
import { AppError } from "../../../errors/index.js";
import { logOperationFailure, runBoundOperation, safeComplete } from "./bound-operation.js";
import { checkScopes } from "./scope-enforcement.js";
import type { ScopeCheckRequest } from "./scope-enforcement.js";
import { errorMessage } from "../../../utils/error-helpers.js";

// ============================================================================
// Constants
// ============================================================================

const SdkBindingMessages = {
  PROMPTS_REGISTERED: "Registered %d prompts with SDK",
  PROMPT_REGISTERED: "Registered prompt: %s",
  NO_PROMPTS: "No prompts to register",
  PROMPT_GETTING: "Getting prompt: %s with args %j",
  PROMPT_ERROR: "Error generating prompt %s:",
} as const;

// ============================================================================
// SDK Binding Options
// ============================================================================

/**
 * Options for binding prompts to an MCP SDK server.
 * @internal
 */
export type PromptBindOptions = ScrubbingBindOptions;

/** The part of the SDK's request extra a prompt binding reads. */
// ============================================================================
// Prompt Registry Class
// ============================================================================

/**
 * Registry for MCP prompts that implements PromptProvider.
 *
 * Extends BaseRegistry for standard CRUD operations (register, get, has, etc.)
 * and provides `bindToSdk()` for registering prompts with MCP SDK server instances.
 *
 * @example
 * ```typescript
 * import { promptRegistry, definePrompt } from 'mcp-server-framework';
 *
 * // Prompts are auto-registered via definePrompt()
 * definePrompt({ name: 'explain', ... });
 *
 * // Registry can be used directly as a provider
 * builder.withPromptProvider(promptRegistry);
 * ```
 */
export class PromptRegistry extends BaseRegistry<PromptDefinition> implements PromptProvider {
  // ──────────────────────────────────────────────────────────────────────────
  // Factory
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Creates an isolated PromptRegistry (no shared global state).
   *
   * Use for testing or when multiple independent registries are needed.
   */
  static createIsolated(): PromptRegistry {
    return new PromptRegistry();
  }
  // ──────────────────────────────────────────────────────────────────────────
  // BaseRegistry Override
  // ──────────────────────────────────────────────────────────────────────────

  protected override get itemTypeName(): string {
    return "Prompt";
  }

  // ──────────────────────────────────────────────────────────────────────────
  // PromptProvider Implementation
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Get all registered prompts.
   */
  getPrompts(): ReadonlyArray<PromptDefinition> {
    return this.getAll();
  }

  /**
   * Check if provider has any prompts.
   */
  hasPrompts(): boolean {
    return this.size > 0;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // SDK Binding
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Registers prompt definitions with an MCP SDK server instance.
   *
   * Each prompt is registered with:
   * - Schema extraction for SDK's raw shape format
   * - Completable wrapping for prompt autocompletion
   * - OpenTelemetry tracing spans
   * - Structured error handling and logging
   *
   * @param sdk - The MCP SDK server instance
   * @param prompts - Prompt definitions to register
   * @param options - Registration context (logger)
   * @internal
   */
  static bindToSdk(sdk: McpServer, prompts: readonly PromptDefinition[], options: PromptBindOptions): void {
    const { logger, resultScrubber } = options;

    if (prompts.length === 0) {
      logger.trace(SdkBindingMessages.NO_PROMPTS);
      return;
    }

    logger.trace(SdkBindingMessages.PROMPTS_REGISTERED, prompts.length);

    for (const prompt of prompts) {
      // @sdk-constraint — SDK registerPrompt expects PromptArgsRawShape (Record<string, ZodType>),
      // NOT a ZodObject.
      const argsShape = PromptRegistry.extractPromptArgsShape(prompt.input);

      // Wrap schema fields with SDK's completable() when a complete callback is provided
      const completableShape =
        argsShape && prompt.complete
          ? PromptRegistry.wrapShapeWithCompletable(argsShape, prompt.complete, logger, resultScrubber)
          : argsShape;

      const config: {
        description: string;
        argsSchema?: Record<string, z.ZodType>;
      } = {
        description: prompt.description,
        ...(completableShape && { argsSchema: completableShape }),
      };

      // @sdk-constraint — registerPrompt generic requires PromptArgsRawShape; config carries extracted shape
      sdk.registerPrompt(
        prompt.name,
        config,
        withProtocolErrors(async (...callArgs: [unknown, ScopeCheckRequest] | [ScopeCheckRequest]) => {
          // @sdk-constraint — the SDK calls `cb(args, extra)` with an args schema and `cb(extra)` without
          const [args, extra] = callArgs.length === 2 ? callArgs : [{}, callArgs[0]];

          // Scope enforcement (RBAC)
          checkScopes({ requiredScopes: prompt.requiredScopes, type: "Prompt", name: prompt.name }, extra, options);

          return runBoundOperation({
            spanName: `mcp.prompt.${prompt.name}`,
            metricName: `prompt:${prompt.name}`,
            attributes: {
              [MCP_ATTRIBUTES.PROMPT_NAME]: prompt.name,
              [MCP_ATTRIBUTES.OPERATION]: "prompt_generate",
            },
            request: extra,
            run: async (span) => {
              logger.trace(SdkBindingMessages.PROMPT_GETTING, prompt.name, args);

              // @sdk-constraint — SDK prompt callback types args as unknown
              const messages = await prompt.generate(args as Record<string, unknown>);

              span.setAttribute(MCP_ATTRIBUTES.RESULT_CONTENT_COUNT, messages.length);

              // Prompt messages reach the model like tool results do: scrubbed as one unit.
              const texts = messages.map((m: PromptMessage) => m.content);
              const scrubbed = resultScrubber === undefined ? texts : scrubTexts(texts, resultScrubber);
              return {
                messages: messages.map((m: PromptMessage, index) => ({
                  role: m.role,
                  content: { type: "text" as const, text: scrubbed[index] ?? "" },
                })),
              };
            },
            toError: (error) => {
              logOperationFailure(logger, SdkBindingMessages.PROMPT_ERROR, prompt.name, error);
              if (error instanceof AppError) return scrubThrownError(error, resultScrubber);
              return scrubThrownError(
                new McpError(ErrorCode.InternalError, `Prompt '${prompt.name}' failed: ${errorMessage(error)}`),
                resultScrubber,
              );
            },
          });
        }),
      );
      logger.trace(SdkBindingMessages.PROMPT_REGISTERED, prompt.name);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Private SDK Binding Helpers
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Extracts the raw shape from a ZodObject for SDK prompt registration.
   *
   * @sdk-constraint — The SDK's `registerPrompt()` passes `argsSchema` directly to
   * `objectFromShape()`, which expects a `Record<string, ZodType>` (raw shape),
   * NOT a ZodObject instance. In contrast, `registerTool()` uses `getZodSchemaObject()`
   * which handles both ZodObject and raw shapes. This asymmetry requires explicit
   * shape extraction for prompts.
   *
   * @param schema - A ZodObject schema (e.g. `z.object({ name: z.string() })`)
   * @returns The raw shape object (e.g. `{ name: z.string() }`) or undefined
   */
  private static extractPromptArgsShape(schema: z.ZodObject | undefined): Record<string, z.ZodType> | undefined {
    if (!schema) return undefined;

    // @type-narrowing — ZodObject.shape is typed as ZodRawShape (Record<string, ZodType>)
    const shape = schema.shape as Record<string, z.ZodType>;

    // Empty shapes are valid — SDK handles them (creates z4mini.object({}))
    // but skipping registration entirely for empty schemas is cleaner
    if (Object.keys(shape).length === 0) return undefined;

    return shape;
  }

  /**
   * Wraps Zod schema shape fields with SDK's `completable()` for prompt autocompletion.
   *
   * When a prompt defines a `complete` callback, each field in the args schema is wrapped
   * so the SDK's built-in completion handler can invoke the callback per-field.
   *
   * @sdk-constraint — The SDK checks `isCompletable(field)` on each Zod schema field
   * and uses `getCompleter(field)` to get the completion callback.
   */
  private static wrapShapeWithCompletable(
    shape: Record<string, z.ZodType>,
    complete: CompletionCallback,
    logger: Logger,
    scrubber: SecretScrubber | undefined,
  ): Record<string, z.ZodType> {
    const wrapped: Record<string, z.ZodType> = {};

    for (const [fieldName, fieldSchema] of Object.entries(shape)) {
      // Clone the schema before wrapping — completable() mutates the Zod object via
      // Object.defineProperty with configurable:false. Since definitions are global
      // singletons (DD-002), a second session would fail with "Cannot redefine property".
      const cloned = fieldSchema.describe(fieldSchema.description ?? "");
      // @sdk-constraint — the SDK types the value by the erased schema; a completion argument is a string
      wrapped[fieldName] = completable(
        cloned,
        safeComplete(complete, fieldName, logger, scrubber) as (value: unknown) => Promise<string[]>,
      );
    }

    return wrapped;
  }
}

// ============================================================================
// Global Singleton Instance
// ============================================================================

/**
 * Global prompt registry singleton.
 *
 * This instance is used by definePrompt() for auto-registration
 * and by createServer() to discover all prompts.
 */
export const globalPromptRegistry = new PromptRegistry();
