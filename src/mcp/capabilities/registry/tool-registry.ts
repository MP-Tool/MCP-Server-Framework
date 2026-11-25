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

import type { ToolDefinition, ToolContext, ToolProvider, AuditToolIoLevel } from "../../types/index.js";
import { secretScrubber } from "../../../utils/scrubbing/index.js";
import type { SecretScrubber } from "../../../logger/index.js";
import { scrubCallToolResult, scrubThrownError } from "./result-scrub.js";
import { JsonRpcErrorCode } from "../../../errors/index.js";
import { MCP_ATTRIBUTES } from "../../../telemetry/index.js";
import { BaseRegistry } from "./base-registry.js";
import { logOperationFailure, runBoundOperation } from "./bound-operation.js";
import { checkScopes } from "./scope-enforcement.js";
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
  TOOL_ERROR: "Tool [%s] failed:",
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
    // The audit stays scrubbed when result scrubbing is disabled.
    const scrubber = resultScrubber ?? secretScrubber;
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
    checkScopes({ requiredScopes: tool.requiredScopes, type: "Tool", name: tool.name }, extra, binding);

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
    let handlerResult: CallToolResult | undefined;

    return runBoundOperation({
      spanName: `mcp.tool.${tool.name}`,
      metricName: tool.name,
      attributes: {
        [MCP_ATTRIBUTES.TOOL_NAME]: tool.name,
        [MCP_ATTRIBUTES.OPERATION]: "tool_call",
      },
      request: context,
      run: async (span) => {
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
          [MCP_ATTRIBUTES.RESULT_IS_ERROR]: result.isError === true,
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive at the SDK result boundary; content may be absent
          [MCP_ATTRIBUTES.RESULT_CONTENT_COUNT]: result.content?.length ?? 0,
        });

        // Central secret-redaction boundary: the only place every tool result
        // passes before it reaches the SDK (→ client transcript → model provider).
        return resultScrubber && tool.scrubResult !== false
          ? scrubCallToolResult(result, resultScrubber, logger, tool.name)
          : result;
      },
      toError: (error) => ToolRegistry.toCallError(error, call, binding),
      onSettled: (success, durationMs) => {
        if (success) {
          logger.debug(SdkBindingMessages.TOOL_COMPLETED, tool.name, durationMs);
        }
        ToolRegistry.auditToolCall(call, success, durationMs, handlerResult, binding);
      },
    });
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

    logOperationFailure(logger, SdkBindingMessages.TOOL_ERROR, tool.name, error);

    if (error instanceof McpError) {
      return scrubThrownError(error, resultScrubber);
    }
    // Thrown errors bypass the result-scrub boundary, and upstream errors can embed API responses.
    // Only the message is scrubbed: the frame is not data, and scrubbed with it, it would put the
    // tool name where the scrubber reads a key — `delete_api_key: …` would mask the whole message.
    const message = errorMessage(error);
    return new McpError(
      ErrorCode.InternalError,
      `Error executing ${tool.name}: ${resultScrubber ? resultScrubber.scrub(message) : message}`,
    );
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
