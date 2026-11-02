/**
 * Task Tool Registry
 *
 * Global registry for MCP task tools that implements TaskToolProvider interface.
 * Extends BaseRegistry for common CRUD operations.
 *
 * The registry is the single authority for task tool definitions:
 * - Storage: CRUD operations via BaseRegistry
 * - SDK Binding: `bindToSdk()` registers task tools with MCP SDK server instances
 *
 * @experimental MCP Tasks is an experimental SDK feature
 * @module mcp/capabilities/registry/task-tool-registry
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AnySchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { ToolTaskHandler as SdkToolTaskHandler } from "@modelcontextprotocol/sdk/experimental/tasks/interfaces.js";
import type { RequestTaskStore } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CreateTaskResult } from "@modelcontextprotocol/sdk/types.js";

import type { z } from "zod";

import type {
  TaskToolDefinition,
  TaskToolProvider,
  TaskCreateContext,
  TaskOperationContext,
  TaskSupport,
} from "../../types/index.js";
import { withSpan, MCP_ATTRIBUTES, SpanKind } from "../../../telemetry/index.js";
import { getServerMetrics } from "../../../telemetry/metrics.js";
import { BaseRegistry } from "./base-registry.js";
import type { ScrubbingBindOptions } from "./base-registry.js";
import {
  buildClientRequests,
  buildRequestContext,
  callChannel,
  createMcpLogSender,
  runInRequestContext,
} from "./request-context.js";
import type { ClientRequestChannel, McpLogSender, RequestBindOptions, SdkRequestExtra } from "./request-context.js";
import { scrubThrownError } from "./result-scrub.js";
import { enforceScopeOrThrow, scopeSubject } from "./scope-enforcement.js";
import { errorMessage } from "../../../utils/error-helpers.js";

// ============================================================================
// Constants
// ============================================================================

const SdkBindingMessages = {
  TASK_TOOLS_REGISTERED: "Registered %d task tools with SDK",
  TASK_TOOL_REGISTERED: "Registered task tool: %s (taskSupport=%s)",
  NO_TASK_TOOLS: "No task tools to register",
  TASK_EXECUTING: "Task tool [%s] executing operation: %s",
  TASK_COMPLETED: "Task tool [%s:%s] completed in %dms",
  TASK_ERROR: "Error in task tool [%s:%s]:",
  TASK_NOT_RESUMED: "Task %s not set back to working, it has ended: %s",
} as const;

/** Fixed, so a caller who is refused cannot choose how long the failed task stays in the store. */
const FAILED_TASK_TTL_MS = 5 * 60 * 1000;

/** Task tools have their own lifecycle and do not emit the per-call tool.call audit. */
const noTaskAudit = (): void => {};

// ============================================================================
// SDK Binding Options
// ============================================================================

/**
 * Options for binding task tools to an MCP SDK server. `resultScrubber` covers thrown errors
 * here; results are scrubbed by the session's task store (see `createScrubbingTaskStore`).
 * @internal
 */
export type TaskToolBindOptions = RequestBindOptions;

/** What every operation of a bound task tool shares. */
interface TaskToolBinding extends TaskToolBindOptions {
  readonly sdk: McpServer;
  /** Bridges framework logs to MCP notifications; unset when the session has no handler. */
  readonly sendMcpLog: McpLogSender | undefined;
}

// ============================================================================
// Task Tool Registry Class
// ============================================================================

/**
 * Registry for MCP task tools that implements TaskToolProvider.
 *
 * Extends BaseRegistry for standard CRUD operations (register, get, has, etc.)
 * and provides `bindToSdk()` for registering task tools with MCP SDK server instances.
 *
 * @experimental MCP Tasks is an experimental SDK feature
 *
 * @example
 * ```typescript
 * import { globalTaskToolRegistry, defineTask } from 'mcp-server-framework';
 *
 * // Task tools are auto-registered via defineTask()
 * defineTask({ name: 'long_job', ... });
 *
 * // Registry can be used directly as a provider
 * builder.withTaskToolProvider(globalTaskToolRegistry);
 * ```
 */
export class TaskToolRegistry extends BaseRegistry<TaskToolDefinition> implements TaskToolProvider {
  // ──────────────────────────────────────────────────────────────────────────
  // Factory
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Creates an isolated TaskToolRegistry (no shared global state).
   *
   * Used for testing.
   */
  static createIsolated(): TaskToolRegistry {
    return new TaskToolRegistry();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // BaseRegistry Override
  // ──────────────────────────────────────────────────────────────────────────

  protected override get itemTypeName(): string {
    return "TaskTool";
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Generic Registration (Variance-Safe)
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Register a task tool from a generic factory function.
   *
   * Centralizes TypeScript generic variance handling. See ToolRegistry for
   * detailed explanation of the variance pattern.
   *
   * @internal Used by defineTask() — prefer registerOrReplace() for non-generic usage.
   */
  registerFromFactory<TInput extends z.ZodType>(taskTool: TaskToolDefinition<TInput>): boolean {
    return this.registerOrReplace(taskTool);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // TaskToolProvider Implementation
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Get all registered task tools.
   *
   * @returns Readonly array of all task tools
   */
  getTaskTools(): ReadonlyArray<TaskToolDefinition> {
    return this.getAll();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // SDK Binding
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Registers task tools with the MCP SDK's experimental tasks API.
   *
   * Each task tool is registered via `sdk.experimental.tasks.registerToolTask()`.
   * The SDK handles the task lifecycle protocol (`tasks/list`, `tasks/get`,
   * `tasks/result`, `tasks/cancel`) automatically when a `taskStore` is provided.
   *
   * @param sdk - The MCP SDK server instance
   * @param taskTools - Task tool definitions to register
   * @param options - Registration context (logger, stateless mode)
   * @internal
   * @experimental
   */
  static bindToSdk(sdk: McpServer, taskTools: readonly TaskToolDefinition[], options: TaskToolBindOptions): void {
    const { logger, anonymousScopes, resultScrubber } = options;
    const binding: TaskToolBinding = { ...options, sdk, sendMcpLog: createMcpLogSender(options) };

    if (taskTools.length === 0) {
      logger.trace(SdkBindingMessages.NO_TASK_TOOLS);
      return;
    }

    logger.trace(SdkBindingMessages.TASK_TOOLS_REGISTERED, taskTools.length);

    for (const taskTool of taskTools) {
      const taskSupport = taskTool.taskSupport ?? "required";

      // @sdk-constraint — SDK registerToolTask has two overloads:
      // Overload 1 (no input): config without inputSchema, ToolTaskHandler<undefined>
      // Overload 2 (with input): config with inputSchema, ToolTaskHandler<InputArgs>
      // We must cast to AnySchema to select overload 2
      const sdkHandler: SdkToolTaskHandler<AnySchema> = {
        createTask: async (args: unknown, extra) => {
          try {
            // Scope enforcement (RBAC) before any background work exists. `createTask` is the
            // only entry point the SDK uses to start a task, so this gates every caller.
            enforceScopeOrThrow(
              taskTool.requiredScopes,
              scopeSubject(extra.authInfo, anonymousScopes),
              "TaskTool",
              taskTool.name,
              logger,
              extra,
            );
            const context = TaskToolRegistry.buildCreateContext(taskSupport, extra, binding);
            return await runInRequestContext(context, extra, binding.sendMcpLog, () =>
              TaskToolRegistry.runTaskOp(
                taskTool,
                "createTask",
                "task_create",
                context,
                { logger, resultScrubber },
                () => taskTool.taskHandler.createTask(args, context),
              ),
            );
          } catch (error) {
            return TaskToolRegistry.createFailedTask(extra.taskStore, error);
          }
        },

        getTask: (args: unknown, extra) => {
          const context = TaskToolRegistry.buildOperationContext(extra, binding);
          return runInRequestContext(context, extra, binding.sendMcpLog, () =>
            TaskToolRegistry.runTaskOp(taskTool, "getTask", "task_get", context, { logger, resultScrubber }, () =>
              taskTool.taskHandler.getTask(args, context),
            ),
          );
        },

        getTaskResult: (args: unknown, extra) => {
          const context = TaskToolRegistry.buildOperationContext(extra, binding);
          return runInRequestContext(context, extra, binding.sendMcpLog, () =>
            TaskToolRegistry.runTaskOp(
              taskTool,
              "getTaskResult",
              "task_get_result",
              context,
              { logger, resultScrubber },
              () => taskTool.taskHandler.getTaskResult(args, context),
            ),
          );
        },
      };

      sdk.experimental.tasks.registerToolTask(
        taskTool.name,
        {
          description: taskTool.description,
          // @sdk-constraint — registerToolTask expects AnySchema; Zod input is compatible at runtime
          inputSchema: taskTool.input as AnySchema,
          execution: { taskSupport },
          ...(taskTool.annotations && { annotations: taskTool.annotations }),
          ...(taskTool._meta && { _meta: taskTool._meta }),
        },
        sdkHandler,
      );

      logger.trace(SdkBindingMessages.TASK_TOOL_REGISTERED, taskTool.name, taskSupport);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Private SDK Binding Helpers
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Records a failed task start as a task in state `failed`.
   *
   * @sdk-constraint — the SDK turns whatever `createTask` throws into an `isError` result, then
   * rejects that for a task-augmented call with `-32602 Invalid task creation result`. A task is
   * the only answer that carries the reason to the client; it reads the result via `tasks/result`.
   */
  private static async createFailedTask(taskStore: RequestTaskStore, error: unknown): Promise<CreateTaskResult> {
    const task = await taskStore.createTask({ ttl: FAILED_TASK_TTL_MS });
    await taskStore.storeTaskResult(task.taskId, "failed", {
      isError: true,
      content: [{ type: "text", text: errorMessage(error) }],
    });
    return { task: { ...task, status: "failed" } };
  }

  /**
   * The context of `createTask`. The task it starts outlives the call, so once the task exists its
   * requests to the client go through the task's own channel; the store is wrapped to catch the id.
   *
   * A client polls unless the SDK does it for an `optional` tool called without a `task` parameter,
   * and that request stays open, so it can ask directly. The SDK does not tell whether the parameter
   * was there; a `ttl` proves it. An `optional` call with a `task` parameter but no `ttl` therefore
   * asks directly too, and the request fails instead of waiting for a poll that never comes.
   */
  private static buildCreateContext(
    taskSupport: TaskSupport,
    extra: SdkRequestExtra & Pick<TaskCreateContext, "taskStore">,
    binding: TaskToolBinding,
  ): TaskCreateContext {
    const { jsonResponse, stateless, logger } = binding;
    const direct = callChannel(extra, jsonResponse);
    const clientPolls = !jsonResponse && (taskSupport === "required" || extra.taskRequestedTtl !== undefined);

    let taskId: string | undefined;
    const trackingStore: RequestTaskStore = {
      ...extra.taskStore,
      createTask: async (params) => {
        const task = await extra.taskStore.createTask(params);
        taskId = task.taskId;
        return task;
      },
    };
    const channel = clientPolls ? TaskToolRegistry.taskChannel(extra.taskStore, () => taskId, direct, logger) : direct;

    return {
      ...buildRequestContext(extra, stateless, noTaskAudit),
      taskStore: clientPolls ? trackingStore : extra.taskStore,
      ...buildClientRequests(binding, channel),
    };
  }

  /** The context of `getTask` and `getTaskResult`, which answer a request of their own. */
  private static buildOperationContext(
    extra: SdkRequestExtra & Pick<TaskOperationContext, "taskStore" | "taskId">,
    binding: TaskToolBinding,
  ): TaskOperationContext {
    return {
      ...buildRequestContext(extra, binding.stateless, noTaskAudit),
      taskStore: extra.taskStore,
      taskId: extra.taskId,
      ...buildClientRequests(binding, callChannel(extra, binding.jsonResponse)),
    };
  }

  /**
   * Sends a task's request through the SDK's task queue, which only `tasks/result` delivers. A client
   * calls that for a task in `input_required`, so the status goes there first and back afterwards.
   * Until the task exists the client has no id to poll, so the request goes the direct way.
   */
  private static taskChannel(
    taskStore: RequestTaskStore,
    currentTaskId: () => string | undefined,
    direct: ClientRequestChannel,
    logger: TaskToolBinding["logger"],
  ): ClientRequestChannel {
    return async (send) => {
      const taskId = currentTaskId();
      if (taskId === undefined) return direct(send);

      await taskStore.updateTaskStatus(taskId, "input_required");
      try {
        return await send({ relatedTask: { taskId } });
      } finally {
        // A task cancelled in the meantime stays cancelled: the store refuses the change.
        await taskStore.updateTaskStatus(taskId, "working").catch((error: unknown) => {
          logger.debug(SdkBindingMessages.TASK_NOT_RESUMED, taskId, errorMessage(error));
        });
      }
    };
  }

  /**
   * Shared skeleton for the three task operations: span + operation logging +
   * per-operation request metrics around the given handler call. The three
   * SDK callbacks differ only in context shape — everything else lives here
   * exactly once.
   */
  private static runTaskOp<T>(
    taskTool: TaskToolDefinition,
    op: "createTask" | "getTask" | "getTaskResult",
    spanOperation: string,
    context: Pick<TaskCreateContext, "requestId" | "sessionId">,
    { logger, resultScrubber }: Pick<ScrubbingBindOptions, "logger" | "resultScrubber">,
    run: () => Promise<T>,
  ): Promise<T> {
    const startTime = Date.now();
    let success = true;
    return withSpan(
      `mcp.task.${taskTool.name}.${op}`,
      async (span) => {
        span.setAttributes({
          [MCP_ATTRIBUTES.TOOL_NAME]: taskTool.name,
          [MCP_ATTRIBUTES.OPERATION]: spanOperation,
          [MCP_ATTRIBUTES.REQUEST_ID]: String(context.requestId),
          ...(context.sessionId && { [MCP_ATTRIBUTES.SESSION_ID]: context.sessionId }),
        });
        try {
          logger.debug(SdkBindingMessages.TASK_EXECUTING, taskTool.name, op);
          return await run();
        } catch (error) {
          success = false;
          span.setAttribute(MCP_ATTRIBUTES.SUCCESS, false);
          logger.error(SdkBindingMessages.TASK_ERROR, taskTool.name, op, error);
          throw scrubThrownError(error, resultScrubber);
        } finally {
          const durationMs = Date.now() - startTime;
          getServerMetrics().recordRequest(`${taskTool.name}:${op}`, durationMs, success);
          if (success) {
            logger.debug(SdkBindingMessages.TASK_COMPLETED, taskTool.name, op, durationMs);
          }
        }
      },
      { kind: SpanKind.SERVER },
    );
  }
}

// ============================================================================
// Global Singleton Instance
// ============================================================================

/**
 * Global task tool registry singleton.
 *
 * This instance is used by defineTask() for auto-registration
 * and by createServer() to discover all task tools.
 */
export const globalTaskToolRegistry = new TaskToolRegistry();
