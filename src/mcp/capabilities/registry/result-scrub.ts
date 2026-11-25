/**
 * Tool-Result Secret Scrubbing
 *
 * The single choke point for redacting secrets from tool output: every
 * `CallToolResult` — regular tools and task tools alike — passes through
 * {@link scrubCallToolResult} before it returns to the SDK (and from there to
 * the client transcript and the model provider).
 *
 * A result is scrubbed as one unit, in two phases: every part is scrubbed and
 * reports what it masked, then every part is purged of what any part masked.
 * So a secret the text scrub found leaves `structuredContent` as well, and one
 * a rule masked in `structuredContent` leaves the text rendered from it.
 *
 * Fail-closed by design: if scrubbing itself fails, the result is withheld and
 * replaced by a generic error — an unscrubbed result never leaves the server.
 *
 * Binary payloads (`image`/`audio` `data`, embedded-resource `blob`) pass
 * through verbatim: value-shape regexes can legitimately match inside base64
 * and would corrupt the payload. Unknown/future content-block types are
 * scrubbed as objects — a corrupted hypothetical binary field is a visible,
 * safe failure; a leaked future text field would be a silent one.
 *
 * Resources are covered by two sibling scrub stages, not this one: the static
 * `ResourceRegistry` scrubs string content on read (`resultScrubber` in
 * `ResourceBindOptions`), the ephemeral `DynamicResourceRegistry` scrubs on
 * register — both needed because `resources/read` bypasses this tool-result
 * boundary entirely.
 *
 * @module mcp/capabilities/registry/result-scrub
 */

import type { TaskStore } from "@modelcontextprotocol/sdk/experimental/tasks/interfaces.js";
import type { CallToolResult, Result, Task } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "../../../logger/index.js";
import { ScrubberError } from "../../../logger/core/index.js";
import {
  SecretScrubber,
  REDACTED_VALUE,
  LiteralSet,
  createLiteralPurger,
  formatOfMimeType,
} from "../../../utils/scrubbing/index.js";
import type { LiteralPurger, SecretScrubberConfig } from "../../../utils/scrubbing/index.js";

/**
 * Consumer-facing configuration for tool-result scrubbing — the shared
 * {@link SecretScrubberConfig} shape under its `createServer`-option name.
 */
export type ScrubToolResultsConfig = SecretScrubberConfig;

type ContentBlock = CallToolResult["content"][number];

/**
 * Phase 1: scrub one content block and report what it masked. String-bearing fields are scrubbed
 * (embedded resource text by its declared type); binary fields (`data`, `blob`) pass through
 * verbatim.
 */
function scrubContentBlock(block: ContentBlock, scrubber: SecretScrubber, literals: LiteralSet): ContentBlock {
  const scrub = (text: string): string => scrubber.scrub(text, literals);
  switch (block.type) {
    case "text":
      return { ...block, text: scrub(block.text) };
    case "resource": {
      const { resource } = block;
      if (!("text" in resource) || typeof resource.text !== "string") return block; // blob variant — binary
      const text = scrubber.scrubDeclared(resource.text, formatOfMimeType(resource.mimeType ?? ""), literals);
      return { ...block, resource: { ...resource, text } };
    }
    case "resource_link":
      return {
        ...block,
        uri: scrub(block.uri),
        name: scrub(block.name),
        ...(block.description !== undefined && { description: scrub(block.description) }),
        ...(block.title !== undefined && { title: scrub(block.title) }),
      };
    case "image":
    case "audio":
      // Binary payloads pass through verbatim (base64 corruption risk).
      return block;
    default:
      // Unknown/future block types: scrub as an object rather than passing
      // verbatim — fail-closed, consistent with this module's contract.
      return scrubber.scrubObject(block, literals) as ContentBlock;
  }
}

/**
 * Phase 2: remove every literal any part of the result masked from one block. Text rendered for
 * the reader also loses masked numbers; an embedded resource may be a document, so it keeps its
 * numbers. A link's `uri` keeps what phase 1 made of it: a coincidental match would break the link.
 */
function purgeContentBlock(block: ContentBlock, purger: LiteralPurger): ContentBlock {
  switch (block.type) {
    case "text":
      return { ...block, text: purger.renderedText(block.text) };
    case "resource": {
      const { resource } = block;
      if (!("text" in resource) || typeof resource.text !== "string") return block;
      return { ...block, resource: { ...resource, text: purger.text(resource.text) } };
    }
    case "resource_link":
      return {
        ...block,
        name: purger.renderedText(block.name),
        ...(block.description !== undefined && { description: purger.renderedText(block.description) }),
        ...(block.title !== undefined && { title: purger.renderedText(block.title) }),
      };
    case "image":
    case "audio":
      return block;
    default:
      return purger.value(block, REDACTED_VALUE) as ContentBlock;
  }
}

/**
 * Scrub secrets from a complete `CallToolResult` (including `isError` results —
 * upstream error messages embed API responses).
 *
 * Never throws. On any scrub failure the original result is withheld and a
 * generic `isError` result is returned instead, carrying zero fragments of the
 * original content or the scrub error (fail-closed).
 */
export function scrubCallToolResult(
  result: CallToolResult,
  scrubber: SecretScrubber,
  logger: Logger,
  toolName: string,
): CallToolResult {
  try {
    // Phase 1: scrub every part, collecting what each part masked or dropped.
    const literals = new LiteralSet();
    const structuredContent =
      result.structuredContent !== undefined
        ? (scrubber.scrubStructured(result.structuredContent, literals) as Record<string, unknown>)
        : undefined;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive at the SDK result boundary; content may be absent at runtime.
    const content = (result.content ?? []).map((block) => scrubContentBlock(block, scrubber, literals));

    // Phase 2: purge every part of what any part masked. The content of a dropped field is no
    // secret by itself, so it leaves the rendered text only, never a field that keeps it.
    const textPurger = createLiteralPurger(literals.all(), REDACTED_VALUE);
    const valuePurger = createLiteralPurger(literals.masked(), REDACTED_VALUE);
    return {
      ...result,
      content: textPurger === undefined ? content : content.map((block) => purgeContentBlock(block, textPurger)),
      ...(structuredContent !== undefined && {
        structuredContent:
          valuePurger === undefined
            ? structuredContent
            : (valuePurger.value(structuredContent, 0) as Record<string, unknown>),
      }),
    };
  } catch (error) {
    const scrubError = new ScrubberError(`Tool [${toolName}] result scrub failed`, {
      cause: error instanceof Error ? error : undefined,
      context: { toolName },
    });
    logger.error("Tool [%s] result scrub failed — withholding result", toolName, scrubError);
    return {
      isError: true,
      content: [{ type: "text", text: "Tool result withheld: secret redaction failed (see server logs)." }],
    };
  }
}

/**
 * Scrub texts that leave the server together — the messages of one prompt, the values of one
 * completion, the entries of one listing — as one unit, like a tool result: a secret found in one
 * is removed from all of them. Throws when scrubbing fails; the caller withholds the output.
 */
export function scrubTexts(texts: readonly string[], scrubber: SecretScrubber): string[] {
  const literals = new LiteralSet();
  const scrubbed = texts.map((text) => scrubber.scrub(text, literals));
  const purger = createLiteralPurger(literals.all(), REDACTED_VALUE);
  return purger === undefined ? scrubbed : scrubbed.map((text) => purger.renderedText(text));
}

/**
 * Scrub an error on its way out of a capability: thrown errors reach the client as protocol
 * errors or tool-error text without passing the result boundary, and upstream errors can embed
 * credentials. Scrubs in place so the error's class and code survive (re-wrapping an `McpError`
 * would also double its "MCP error" message prefix).
 *
 * @returns The error to rethrow
 */
export function scrubThrownError(error: unknown, scrubber: SecretScrubber | undefined): unknown {
  if (!scrubber) return error;
  if (!(error instanceof Error)) return new Error(scrubber.scrub(String(error)));
  error.message = scrubber.scrub(error.message);
  // The stack embeds the original message, and span export only knows the default rules.
  if (error.stack !== undefined) error.stack = scrubber.scrub(error.stack);
  if ("data" in error && error.data !== undefined) {
    error.data = scrubber.scrubObject(error.data);
  }
  return error;
}

/**
 * Wrap a task store so that nothing reaches its backing store or the client unscrubbed: task
 * results and `statusMessage`, which `tasks/get`, `tasks/list` and status notifications return.
 * The SDK answers these from the store and never calls a task tool's own `getTask` or
 * `getTaskResult`. Writes are scrubbed because the store may be persistent, reads because a
 * consumer can also write to its own store directly. Task tools have no per-tool scrub opt-out.
 */
export function createScrubbingTaskStore(store: TaskStore, scrubber: SecretScrubber, logger: Logger): TaskStore {
  const scrubResult = (result: Result, taskId: string): CallToolResult =>
    // @sdk-constraint — the store types results as the generic `Result`; only task tools write here
    scrubCallToolResult(result as CallToolResult, scrubber, logger, `task ${taskId}`);
  const scrubTask = (task: Task): Task =>
    task.statusMessage === undefined ? task : { ...task, statusMessage: scrubber.scrub(task.statusMessage) };

  return {
    createTask: (...args) => store.createTask(...args),
    getTask: async (...args) => {
      const task = await store.getTask(...args);
      return task && scrubTask(task);
    },
    storeTaskResult: (taskId, status, result, sessionId) =>
      store.storeTaskResult(taskId, status, scrubResult(result, taskId), sessionId),
    getTaskResult: async (taskId, sessionId) => scrubResult(await store.getTaskResult(taskId, sessionId), taskId),
    updateTaskStatus: (taskId, status, statusMessage, sessionId) =>
      store.updateTaskStatus(taskId, status, statusMessage && scrubber.scrub(statusMessage), sessionId),
    listTasks: async (...args) => {
      const page = await store.listTasks(...args);
      return { ...page, tasks: page.tasks.map(scrubTask) };
    },
  };
}
