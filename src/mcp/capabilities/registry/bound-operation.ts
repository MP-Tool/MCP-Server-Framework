/**
 * Bound Operation
 *
 * What every capability's request has in common once the SDK has called it: its span, its request
 * metric, and how a failure is logged. Tools, task tools, prompts and resources all run through
 * here, so they report the same way.
 *
 * @module mcp/capabilities/registry/bound-operation
 */

import { AppError } from "../../../errors/index.js";
import type { Logger } from "../../../logger/index.js";
import { withSpan, MCP_ATTRIBUTES, SpanKind } from "../../../telemetry/index.js";
import type { AsyncSpanCallback } from "../../../telemetry/index.js";
import { getServerMetrics } from "../../../telemetry/metrics.js";
import { errorMessage } from "../../../utils/error-helpers.js";
import type { SecretScrubber } from "../../../utils/scrubbing/index.js";
import type { CompletionCallback } from "../../types/index.js";
import { scrubTexts } from "./result-scrub.js";

type OperationSpan = Parameters<AsyncSpanCallback<unknown>>[0];

/** One request to a capability. */
export interface BoundOperation<T> {
  readonly spanName: string;
  /** The name in the request metrics. */
  readonly metricName: string;
  /** What identifies the operation on the span; the request's ids are added. */
  readonly attributes: Record<string, string>;
  readonly request: {
    readonly requestId?: string | number | undefined;
    readonly sessionId?: string | undefined;
  };
  readonly run: (span: OperationSpan) => Promise<T>;
  /** Logs a failure and returns the error to answer with. */
  readonly toError: (error: unknown) => unknown;
  /** Called last, whichever way the operation ended. */
  readonly onSettled?: (success: boolean, durationMs: number) => void;
}

/** Runs one request to a capability inside its span and records it in the request metrics. */
export function runBoundOperation<T>(operation: BoundOperation<T>): Promise<T> {
  const { spanName, metricName, attributes, request, run, toError, onSettled } = operation;
  const startTime = Date.now();
  let success = true;

  return withSpan(
    spanName,
    async (span) => {
      span.setAttributes({
        ...attributes,
        ...(request.requestId !== undefined && { [MCP_ATTRIBUTES.REQUEST_ID]: String(request.requestId) }),
        ...(request.sessionId && { [MCP_ATTRIBUTES.SESSION_ID]: request.sessionId }),
      });
      try {
        const result = await run(span);
        span.setAttribute(MCP_ATTRIBUTES.SUCCESS, true);
        return result;
      } catch (error) {
        success = false;
        span.setAttribute(MCP_ATTRIBUTES.SUCCESS, false);
        throw toError(error);
      } finally {
        const durationMs = Date.now() - startTime;
        getServerMetrics().recordRequest(metricName, durationMs, success);
        onSettled?.(success, durationMs);
      }
    },
    { kind: SpanKind.SERVER },
  );
}

/**
 * Logs a failed operation: a mistake of the caller is a warning, everything else an error.
 *
 * @param message - Format string with `%s` for the subject, followed by the error. Log lines are
 *   scrubbed whole, so the subject must not stand right before a `:` — the scrubber would read it
 *   as a key and mask the error of a tool named like `delete_api_key`.
 * @param subject - What failed, e.g. the tool's name
 */
export function logOperationFailure(logger: Logger, message: string, subject: string, error: unknown): void {
  if (error instanceof AppError && error.statusCode < 500) {
    logger.warn(message, subject, error.message);
  } else {
    logger.error(message, subject, error);
  }
}

/**
 * Binds a completion callback to one argument. Its values reach the client like any output, so they
 * are scrubbed as one unit when a scrubber is bound. Completion is a convenience: a failing callback,
 * or a failing scrub, completes nothing instead of failing the request.
 */
export function safeComplete(
  complete: CompletionCallback,
  argName: string,
  logger: Logger,
  scrubber: SecretScrubber | undefined,
): (value: string) => Promise<string[]> {
  return async (value) => {
    try {
      const { values } = await complete(argName, value);
      return scrubber === undefined ? values : scrubTexts(values, scrubber);
    } catch (error) {
      logger.warn("Completion callback for '%s' failed: %s", argName, errorMessage(error));
      return [];
    }
  };
}
