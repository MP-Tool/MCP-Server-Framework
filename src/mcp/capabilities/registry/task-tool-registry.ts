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

import type {
  TaskToolDefinition,
  TaskToolProvider,
  TaskCreateContext,
  TaskOperationContext,
  TaskSupport,
  TaskToolStore,
  ToolContext,
} from "../../types/index.js";
import { MCP_ATTRIBUTES } from "../../../telemetry/index.js";
import { BaseRegistry } from "./base-registry.js";
import {
  buildClientRequests,
  buildRequestContext,
  callChannel,
  createMcpLogSender,
  runInRequestContext,
} from "./request-context.js";
import type { ClientRequestChannel, McpLogSender, RequestBindOptions, SdkRequestExtra } from "./request-context.js";
import { scrubThrownError } from "./result-scrub.js";
import { logOperationFailure, runBoundOperation } from "./bound-operation.js";
import { checkScopes } from "./scope-enforcement.js";
import { errorMessage } from "../../../utils/error-helpers.js";

// ============================================================================
// Constants
// ============================================================================

const SdkBindingMessages = {
  TASK_TOOLS_REGISTERED: "Registered %d task tools with SDK",
  TASK_TOOL_REGISTERED: "Registered task tool: %s (taskSupport=%s)",
  NO_TASK_TOOLS: "No task tools to register",
  TASK_EXECUTING: "Task tool [%s] executing operation: %s",
  TASK_COMPLETED: "Task tool [%s] completed in %dms",
  TASK_ERROR: "Error in task tool [%s]:",
  TASK_NOT_RESUMED: "Task %s not set back to working, it has ended: %s",
} as const;

/** Fixed, so a caller who is refused cannot choose how long the failed task stays in the store. */
const FAILED_TASK_TTL_MS = 5 * 60 * 1000;

/**
 * The SDK's task store, typed for what it holds here.
 *
 * @sdk-constraint — the SDK types stored results as the generic `Result`; only task tools write to a
 * session's task store, and what they store are tool results (see `createScrubbingTaskStore`).
 */
function asTaskToolStore(store: RequestTaskStore): TaskToolStore {
  return store as TaskToolStore;
}

/** The span's operation attribute for each task operation. */
const TASK_SPAN_OPERATIONS = {
  createTask: "task_create",
  getTask: "task_get",
  getTaskResult: "task_get_result",
} as const;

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
    const { logger } = options;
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
            checkScopes(
              { requiredScopes: taskTool.requiredScopes, type: "TaskTool", name: taskTool.name },
              extra,
              binding,
            );
            const context = TaskToolRegistry.buildCreateContext(taskSupport, extra, binding);
            return await TaskToolRegistry.runTaskOp(taskTool, "createTask", context, extra, binding, () =>
              taskTool.taskHandler.createTask(args, context),
            );
          } catch (error) {
            return TaskToolRegistry.createFailedTask(extra.taskStore, error);
          }
        },

        getTask: (args: unknown, extra) => {
          const context = TaskToolRegistry.buildOperationContext(extra, binding);
          return TaskToolRegistry.runTaskOp(taskTool, "getTask", context, extra, binding, () =>
            taskTool.taskHandler.getTask(args, context),
          );
        },

        getTaskResult: (args: unknown, extra) => {
          const context = TaskToolRegistry.buildOperationContext(extra, binding);
          return TaskToolRegistry.runTaskOp(taskTool, "getTaskResult", context, extra, binding, () =>
            taskTool.taskHandler.getTaskResult(args, context),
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
    extra: SdkRequestExtra & { readonly taskStore: RequestTaskStore },
    binding: TaskToolBinding,
  ): TaskCreateContext {
    const { jsonResponse, stateless, logger } = binding;
    const store = asTaskToolStore(extra.taskStore);
    const direct = callChannel(extra, jsonResponse);
    const clientPolls = !jsonResponse && (taskSupport === "required" || extra.taskRequestedTtl !== undefined);

    let taskId: string | undefined;
    const trackingStore: TaskToolStore = {
      ...store,
      createTask: async (params) => {
        const task = await store.createTask(params);
        taskId = task.taskId;
        return task;
      },
    };
    const channel = clientPolls ? TaskToolRegistry.taskChannel(store, () => taskId, direct, logger) : direct;

    return {
      ...buildRequestContext(extra, stateless, noTaskAudit),
      taskStore: clientPolls ? trackingStore : store,
      ...buildClientRequests(binding, channel),
    };
  }

  /** The context of `getTask` and `getTaskResult`, which answer a request of their own. */
  private static buildOperationContext(
    extra: SdkRequestExtra & Pick<TaskOperationContext, "taskId"> & { readonly taskStore: RequestTaskStore },
    binding: TaskToolBinding,
  ): TaskOperationContext {
    return {
      ...buildRequestContext(extra, binding.stateless, noTaskAudit),
      taskStore: asTaskToolStore(extra.taskStore),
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
    taskStore: Pick<TaskToolStore, "updateTaskStatus">,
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

  /** One task operation, inside its ambient context. The three differ only in context shape. */
  private static runTaskOp<T>(
    taskTool: TaskToolDefinition,
    op: keyof typeof TASK_SPAN_OPERATIONS,
    context: ToolContext,
    extra: SdkRequestExtra,
    binding: TaskToolBinding,
    run: () => Promise<T>,
  ): Promise<T> {
    const { logger, resultScrubber, sendMcpLog } = binding;
    const label = `${taskTool.name}:${op}`;
    return runInRequestContext(context, extra, sendMcpLog, () =>
      runBoundOperation({
        spanName: `mcp.task.${taskTool.name}.${op}`,
        metricName: label,
        attributes: {
          [MCP_ATTRIBUTES.TOOL_NAME]: taskTool.name,
          [MCP_ATTRIBUTES.OPERATION]: TASK_SPAN_OPERATIONS[op],
        },
        request: context,
        run: () => {
          logger.debug(SdkBindingMessages.TASK_EXECUTING, taskTool.name, op);
          return run();
        },
        toError: (error) => {
          logOperationFailure(logger, SdkBindingMessages.TASK_ERROR, label, error);
          return scrubThrownError(error, resultScrubber);
        },
        onSettled: (success, durationMs) => {
          if (success) {
            logger.debug(SdkBindingMessages.TASK_COMPLETED, label, durationMs);
          }
        },
      }),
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
