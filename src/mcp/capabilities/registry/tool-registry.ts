/**
 * Tool Registry
 *
 * Global registry for MCP tools that implements ToolProvider interface.
 * Extends BaseRegistry for common CRUD operations and provides SDK binding.
 *
 * The registry is the single authority for tool definitions:
 * - Storage: CRUD operations via BaseRegistry
 * - SDK Binding: `bindToSdk()` registers tools with MCP SDK server instances
 *
 * @module mcp/capabilities/registry/tool-registry
 */

import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type { z } from "zod";

import type { ToolDefinition, ToolContext, ToolProvider, AuditToolIoLevel } from "../../types/index.js";
import { SecretScrubber } from "../../../logger/index.js";
import { scrubCallToolResult, scrubThrownError } from "./result-scrub.js";
import { JsonRpcErrorCode, AppError } from "../../../errors/index.js";
import { withSpan, MCP_ATTRIBUTES, SpanKind } from "../../../telemetry/index.js";
import { getServerMetrics } from "../../../telemetry/metrics.js";
import { BaseRegistry } from "./base-registry.js";
import { enforceScopeOrThrow, scopeSubject } from "./scope-enforcement.js";
import {
  buildClientRequests,
  buildRequestContext,
  callChannel,
  createMcpLogSender,
  runInRequestContext,
} from "./request-context.js";
import type { McpLogSender, RequestBindOptions, SdkRequestExtra } from "./request-context.js";
import { auditActor, logAuditEvent } from "../../../logger/audit/index.js";
import { errorMessage } from "../../../utils/error-helpers.js";

// ============================================================================
// Constants
// ============================================================================

const SdkBindingMessages = {
  TOOLS_REGISTERED: "Registered %d tools with SDK",
  TOOL_REGISTERED: "Registered tool: %s",
  NO_TOOLS: "No tools to register",
  TOOL_EXECUTING: "Tool [%s] executing",
  TOOL_COMPLETED: "Tool [%s] completed in %dms",
  TOOL_CANCELLED: "Tool [%s] cancelled",
  TOOL_ERROR: "Error executing %s:",
  REQUEST_CANCELLED_BEFORE: "Request was cancelled before execution",
  REQUEST_CANCELLED: "Request was cancelled",
} as const;

// ============================================================================
// SDK Binding Options
// ============================================================================

/**
 * Options for binding tools to an MCP SDK server. Tools can opt out of result
 * scrubbing individually via `ToolDefinition.scrubResult: false`.
 * @internal
 */
export interface ToolBindOptions extends RequestBindOptions {
  /**
   * How much request/response detail the per-call `tool.call` audit records
   * (always secret-scrubbed). Defaults to `"summary"` when omitted.
   */
  readonly auditToolIo?: AuditToolIoLevel | undefined;
}

/** What every call of a bound tool shares. */
interface ToolCallBinding extends ToolBindOptions {
  readonly sdk: McpServer;
  readonly auditToolIo: AuditToolIoLevel;
  /** Bridges framework logs to MCP notifications; unset when the session has no handler. */
  readonly sendMcpLog: McpLogSender | undefined;
}

/** One call of a tool. */
interface ToolCall {
  readonly tool: ToolDefinition;
  readonly args: Record<string, unknown>;
  readonly context: ToolContext;
  /** Domain detail the handler recorded, merged into the `tool.call` audit record. */
  readonly auditDetail: Record<string, unknown>;
}

// ============================================================================
// Audit Helpers
// ============================================================================

/** Max serialized size (chars) of the `full`-level result body before it is truncated. */
const AUDIT_RESULT_MAX_CHARS = 8_192;

/** Lazily-created base scrubber used for the audit when result scrubbing is disabled. */
let baseAuditScrubber: SecretScrubber | undefined;
function auditScrubberOf(configured: SecretScrubber | undefined): SecretScrubber {
  return configured ?? (baseAuditScrubber ??= new SecretScrubber());
}

/**
 * Merge `patch` into the per-call audit accumulator: array-valued keys are **appended** (so
 * repeated `{ affected: [...] }` calls accumulate), other keys replace.
 */
function mergeAuditDetail(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(patch)) {
    const existing = target[key];
    if (Array.isArray(existing) && Array.isArray(value)) existing.push(...value);
    else target[key] = value;
  }
}

/** Compact, scrubbed summary of a tool result for the audit trail. */
function summarizeResult(
  result: CallToolResult,
  level: AuditToolIoLevel,
  scrubber: SecretScrubber,
): Record<string, unknown> {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive at the SDK result boundary; content may be absent at runtime.
  const content = result.content ?? [];
  const summary: Record<string, unknown> = {
    isError: result.isError === true,
    contentCount: content.length,
    contentTypes: [...new Set(content.map((c) => c.type))],
  };
  if (level === "full" && result.structuredContent !== undefined) {
    const scrubbed = scrubber.scrubObject(result.structuredContent);
    const serialized = JSON.stringify(scrubbed);
    summary.structuredContent =
      serialized.length > AUDIT_RESULT_MAX_CHARS ? { _truncated: true, bytes: serialized.length } : scrubbed;
  }
  return summary;
}

/**
 * Build the `tool.call` audit `detail`: the (scrubbed) request args + a result summary per the
 * `auditToolIo` level, plus the accumulated domain detail (affected resources, effects). Everything
 * is secret-scrubbed — resource ids/names stay readable, sensitive values are masked. Never throws:
 * a scrub/serialize failure degrades to the minimal record (fail-safe, never adds unscrubbed data).
 */
function buildAuditDetail(
  durationMs: number,
  args: Record<string, unknown>,
  result: CallToolResult | undefined,
  domainDetail: Record<string, unknown>,
  level: AuditToolIoLevel,
  resultScrubber: SecretScrubber | undefined,
): Record<string, unknown> {
  const detail: Record<string, unknown> = { durationMs };
  try {
    const scrubber = auditScrubberOf(resultScrubber);
    if (level !== "off") {
      detail.input = scrubber.scrubObject(args);
      if (result) detail.result = summarizeResult(result, level, scrubber);
    }
    // Domain detail (affected resources, effects) is always recorded, scrubbed.
    const domain = scrubber.scrubObject(domainDetail);
    if (domain && typeof domain === "object") Object.assign(detail, domain);
  } catch {
    detail.auditError = true;
  }
  return detail;
}

// ============================================================================
// Tool Registry Class
// ============================================================================

/**
 * Registry for MCP tools that implements ToolProvider.
 *
 * Extends BaseRegistry for standard CRUD operations (register, get, has, etc.)
 * and provides `bindToSdk()` for registering tools with MCP SDK server instances.
 *
 * @example
 * ```typescript
 * import { toolRegistry, defineTool } from 'mcp-server-framework';
 *
 * // Tools are auto-registered via defineTool()
 * defineTool({ name: 'greet', ... });
 *
 * // Registry can be used directly as a provider
 * builder.withToolProvider(toolRegistry);
 * ```
 */
export class ToolRegistry extends BaseRegistry<ToolDefinition> implements ToolProvider {
  // ──────────────────────────────────────────────────────────────────────────
  // Factory
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Creates an isolated ToolRegistry (no shared global state).
   *
   * Used for testing.
   */
  static createIsolated(): ToolRegistry {
    return new ToolRegistry();
  }
  // ──────────────────────────────────────────────────────────────────────────
  // BaseRegistry Override
  // ──────────────────────────────────────────────────────────────────────────

  protected override get itemTypeName(): string {
    return "Tool";
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Generic Registration (Variance-Safe)
  // ──────────────────────────────────────────────────────────────────────────
  /**
   * Register a tool from a generic factory function.
   *
   * Centralizes TypeScript generic variance handling. `ToolDefinition<TInput>`
   * is invariant — `TInput` appears in both covariant (input property) and
   * contravariant (handler parameter) positions via Zod's type mapping.
   * TypeScript requires `as unknown as` because neither `ToolDefinition<TInput>`
   * nor `ToolDefinition<ZodType>` sufficiently overlaps with the other.
   *
   * This is safe because the MCP SDK validates input via the Zod schema
   * at runtime before the handler is invoked.
   *
   * @internal Used by defineTool() — prefer registerOrReplace() for non-generic usage.
   */
  registerFromFactory<TInput extends z.ZodType, TOutput extends z.ZodType>(
    tool: ToolDefinition<TInput, TOutput>,
  ): boolean {
    // @type-variance — Generic input/output erased for homogeneous storage; SDK validates at runtime
    return this.registerOrReplace(tool as unknown as ToolDefinition);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // ToolProvider Implementation
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Get all registered tools.
   *
   * @returns Readonly array of all tools
   */
  getTools(): ReadonlyArray<ToolDefinition> {
    return this.getAll();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // SDK Binding
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Registers tool definitions with an MCP SDK server instance.
   *
   * Each tool is registered with:
   * - SDK-native cancellation via `extra.signal` (AbortSignal per request)
   * - Rate-limited progress reporting via `extra.sendNotification`
   * - Structured error handling with MCP error codes
   * - OpenTelemetry tracing spans and metrics recording
   * - Tool annotations passed through to the SDK
   *
   * @param sdk - The MCP SDK server instance
   * @param tools - Tool definitions to register
   * @param options - Registration context (logger, stateless mode)
   * @internal
   */
  static bindToSdk(sdk: McpServer, tools: readonly ToolDefinition[], options: ToolBindOptions): void {
    const { logger } = options;
    const auditToolIo: AuditToolIoLevel = options.auditToolIo ?? "summary";

    // When set, any logger.*() call during tool execution is also forwarded
    // to the connected MCP client as a notifications/message notification.
    const sendMcpLog = createMcpLogSender(options);

    if (tools.length === 0) {
      logger.trace(SdkBindingMessages.NO_TOOLS);
      return;
    }

    logger.trace(SdkBindingMessages.TOOLS_REGISTERED, tools.length);

    const binding: ToolCallBinding = { ...options, sdk, auditToolIo, sendMcpLog };

    for (const tool of tools) {
      sdk.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: tool.input,
          ...(tool.output && { outputSchema: tool.output }),
          ...(tool.annotations && { annotations: tool.annotations }),
          ...(tool._meta && { _meta: tool._meta }),
        },
        // @sdk-constraint — the SDK types args by the erased schema; it has validated them against `tool.input`
        (args, extra) => ToolRegistry.handleToolCall(tool, args as Record<string, unknown>, extra, binding),
      );

      logger.trace(SdkBindingMessages.TOOL_REGISTERED, tool.name);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Private SDK Binding Helpers
  // ──────────────────────────────────────────────────────────────────────────

  /** One `tools/call`: scope check, then the handler inside its tool and log context. */
  private static async handleToolCall(
    tool: ToolDefinition,
    args: Record<string, unknown>,
    extra: SdkRequestExtra,
    binding: ToolCallBinding,
  ): Promise<CallToolResult> {
    // Tool-level scope enforcement (RBAC). Anonymous requests fall back to the
    // restricted anonymous scope set (if configured) so they are gated too;
    // `context.auth` stays derived from the real `authInfo` only.
    enforceScopeOrThrow(
      tool.requiredScopes,
      // SDK flows req.auth → extra.authInfo when bearer auth middleware is active
      scopeSubject(extra.authInfo, binding.anonymousScopes),
      "Tool",
      tool.name,
      binding.logger,
      extra,
    );

    // Per-call audit accumulator: domain detail (e.g. affected resources) the handler
    // attaches via context.recordAuditDetail, merged into the final tool.call event.
    const auditDetail: Record<string, unknown> = {};
    const context: ToolContext = {
      ...buildRequestContext(extra, binding.stateless, (detail) => {
        mergeAuditDetail(auditDetail, detail);
      }),
      ...buildClientRequests(binding, callChannel(extra, binding.jsonResponse)),
    };

    return runInRequestContext(context, extra, binding.sendMcpLog, () =>
      ToolRegistry.executeToolCall({ tool, args, context, auditDetail }, binding),
    );
  }

  /**
   * Executes a tool handler with cancellation, progress, tracing, and error handling.
   */
  private static executeToolCall(call: ToolCall, binding: ToolCallBinding): Promise<CallToolResult> {
    const { tool, args, context } = call;
    const { logger, resultScrubber } = binding;
    const startTime = Date.now();
    let success = true;
    let handlerResult: CallToolResult | undefined;

    return withSpan(
      `mcp.tool.${tool.name}`,
      async (span) => {
        span.setAttributes({
          [MCP_ATTRIBUTES.TOOL_NAME]: tool.name,
          [MCP_ATTRIBUTES.OPERATION]: "tool_call",
          [MCP_ATTRIBUTES.REQUEST_ID]: String(context.requestId),
          ...(context.sessionId && {
            [MCP_ATTRIBUTES.SESSION_ID]: context.sessionId,
          }),
        });

        try {
          // Check for pre-cancellation
          if (context.abortSignal.aborted) {
            // @sdk-constraint — SDK ErrorCode has no cancellation code; use framework's REQUEST_CANCELLED (-32002)
            throw new McpError(JsonRpcErrorCode.REQUEST_CANCELLED, SdkBindingMessages.REQUEST_CANCELLED_BEFORE);
          }

          logger.debug(SdkBindingMessages.TOOL_EXECUTING, tool.name);

          const result = await tool.handler(args, context);
          handlerResult = result; // captured (raw) for the audit trail; the audit scrubs independently

          // Record result metadata on span
          span.setAttributes({
            [MCP_ATTRIBUTES.SUCCESS]: true,
            [MCP_ATTRIBUTES.RESULT_IS_ERROR]: result.isError === true,
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive at the SDK result boundary; content may be absent at runtime.
            [MCP_ATTRIBUTES.RESULT_CONTENT_COUNT]: result.content?.length ?? 0,
          });

          // Central secret-redaction boundary: the only place every tool result
          // passes before it reaches the SDK (→ client transcript → model provider).
          return resultScrubber && tool.scrubResult !== false
            ? scrubCallToolResult(result, resultScrubber, logger, tool.name)
            : result;
        } catch (error) {
          success = false;
          span.setAttribute(MCP_ATTRIBUTES.SUCCESS, false);
          throw ToolRegistry.toCallError(error, call, binding);
        } finally {
          const durationMs = Date.now() - startTime;
          getServerMetrics().recordRequest(tool.name, durationMs, success);
          if (success) {
            logger.debug(SdkBindingMessages.TOOL_COMPLETED, tool.name, durationMs);
          }
          ToolRegistry.auditToolCall(call, success, durationMs, handlerResult, binding);
        }
      },
      { kind: SpanKind.SERVER },
    );
  }

  /** Logs a failed tool call and returns the error the SDK should answer with. */
  private static toCallError(error: unknown, { tool, context }: ToolCall, binding: ToolCallBinding): unknown {
    const { logger, resultScrubber } = binding;

    // Handle cancellation
    if (context.abortSignal.aborted || (error instanceof Error && error.name === "AbortError")) {
      logger.info(SdkBindingMessages.TOOL_CANCELLED, tool.name);
      // @sdk-constraint — SDK ErrorCode has no cancellation code; use framework's REQUEST_CANCELLED (-32002)
      return new McpError(JsonRpcErrorCode.REQUEST_CANCELLED, SdkBindingMessages.REQUEST_CANCELLED);
    }

    if (error instanceof AppError && error.statusCode < 500) {
      logger.warn(SdkBindingMessages.TOOL_ERROR, tool.name, error.message);
    } else {
      logger.error(SdkBindingMessages.TOOL_ERROR, tool.name, error);
    }

    if (error instanceof McpError) {
      return scrubThrownError(error, resultScrubber);
    }
    // Thrown protocol errors bypass the result-scrub boundary — scrub the
    // wrapped message too, since upstream errors can embed API responses.
    const wrapped = `Error executing ${tool.name}: ${errorMessage(error)}`;
    return new McpError(ErrorCode.InternalError, resultScrubber ? resultScrubber.scrub(wrapped) : wrapped);
  }

  /**
   * Audit trail: every tool invocation as one correlatable request→response record
   * (actor ↔ session ↔ request ↔ tool ↔ what was requested/affected/returned).
   */
  private static auditToolCall(
    { tool, args, context, auditDetail }: ToolCall,
    success: boolean,
    durationMs: number,
    result: CallToolResult | undefined,
    { auditToolIo, resultScrubber }: ToolCallBinding,
  ): void {
    logAuditEvent({
      category: "tool",
      action: "tool.call",
      outcome: success ? "success" : "failure",
      requestId: String(context.requestId),
      target: tool.name,
      actor: auditActor(context.sessionId, context.auth),
      detail: buildAuditDetail(durationMs, args, result, auditDetail, auditToolIo, resultScrubber),
    });
  }
}

// ============================================================================
// Global Singleton Instance
// ============================================================================

/**
 * Global tool registry singleton.
 *
 * This instance is used by defineTool() for auto-registration
 * and by createServer() to discover all tools.
 */
export const globalToolRegistry = new ToolRegistry();
