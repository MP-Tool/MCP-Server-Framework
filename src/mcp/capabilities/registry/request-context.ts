/**
 * Request Context
 *
 * What a tool handler and a task tool handler share for one request: the context they receive,
 * how they reach the client, and the ambient context around them (`getCurrentToolContext()`,
 * forwarded logs). Kept in one place so both kinds of handler get the same.
 *
 * @module mcp/capabilities/registry/request-context
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra, RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";

import type { ToolContext } from "../../types/index.js";
import { createProgressReporter } from "../../handlers/index.js";
import { runWithToolContext } from "../../current-tool-context.js";
import { mcpLogger } from "../../../logger/mcp-logger.js";
import type { LogNotificationHandler } from "../../../logger/core/index.js";
import { withExtendedContext } from "../../../logger/core/context.js";
import { authUsername } from "../../../utils/auth-identity.js";
import { currentCaller } from "../../../utils/request-caller.js";
import type { ScrubbingBindOptions } from "./base-registry.js";

/** The SDK's `extra` argument of a request callback. */
export type SdkRequestExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/**
 * Bind options for registries whose handlers run with a {@link ToolContext}.
 * @internal
 */
export interface RequestBindOptions extends ScrubbingBindOptions {
  readonly stateless: boolean;
  /**
   * Whether the transport answers with plain JSON instead of an SSE stream. Decides how a
   * handler's client requests (elicitation, sampling, roots) reach the client.
   */
  readonly jsonResponse?: boolean | undefined;
  /** Session-level notification handler for bridging framework logs → MCP notifications/message */
  readonly logNotificationHandler?: LogNotificationHandler | undefined;
}

/** Sends framework logs to the client as MCP notifications. */
export type McpLogSender = ReturnType<typeof mcpLogger.createContextLogger>;

/**
 * Bridges the framework logger to MCP notifications/message for one session.
 *
 * Log notifications reach the same client transcript as results, so they are scrubbed with the
 * same configured instance (the context logger falls back to the default scrubber when result
 * scrubbing is disabled).
 *
 * @returns The sender, or `undefined` when the session has no notification handler
 */
export function createMcpLogSender({
  logNotificationHandler,
  resultScrubber,
}: Pick<RequestBindOptions, "logNotificationHandler" | "resultScrubber">): McpLogSender | undefined {
  return logNotificationHandler ? mcpLogger.createContextLogger(logNotificationHandler, resultScrubber) : undefined;
}

/** Builds the part of the handler context that comes from the request itself. */
export function buildRequestContext(
  extra: SdkRequestExtra,
  stateless: boolean,
  recordAuditDetail: ToolContext["recordAuditDetail"],
): ToolContext {
  const { signal: abortSignal, requestId, sessionId, authInfo } = extra;
  const sendNotification = extra.sendNotification.bind(extra);

  return {
    reportProgress: createProgressReporter(sendNotification, extra._meta?.progressToken),
    abortSignal,
    requestId,
    sessionId,
    stateless,
    caller: currentCaller(),
    sendNotification,
    recordAuditDetail,
    // authInfo.extra is populated by the onAuthenticated hook in auth-middleware.ts.
    ...(authInfo && { auth: { authInfo, extra: authInfo.extra } }),
  };
}

/**
 * How one request to the client travels. It wraps the send, as a task has to change its status
 * around it.
 */
export type ClientRequestChannel = <T>(send: (options: RequestOptions) => Promise<T>) => Promise<T>;

/**
 * Sends on the stream of the request being handled: without `relatedRequestId` the SDK uses the
 * standalone GET stream, and a client that has none open never sees the request. In JSON response
 * mode the request has no stream and the SDK would drop it, so the GET stream is all there is.
 * The signal ties the request to the call, so cancelling one cancels the other.
 */
export function callChannel(extra: SdkRequestExtra, jsonResponse: boolean | undefined): ClientRequestChannel {
  const options: RequestOptions = {
    signal: extra.signal,
    ...(!jsonResponse && { relatedRequestId: extra.requestId }),
  };
  return (send) => send(options);
}

/** The client requests a handler can make: only in stateful mode and with the client's capability. */
export function buildClientRequests(
  { sdk, stateless }: { readonly sdk: McpServer; readonly stateless: boolean },
  channel: ClientRequestChannel,
): Pick<ToolContext, "createMessage" | "listRoots" | "elicitInput"> {
  if (stateless) return {};
  const clientCaps = sdk.server.getClientCapabilities();

  return {
    ...(clientCaps?.sampling && {
      createMessage: (params: Parameters<NonNullable<ToolContext["createMessage"]>>[0]) =>
        channel((options) => sdk.server.createMessage(params, options)),
    }),
    ...(clientCaps?.roots && { listRoots: () => channel((options) => sdk.server.listRoots(undefined, options)) }),
    ...(clientCaps?.elicitation && {
      elicitInput: (params: Parameters<NonNullable<ToolContext["elicitInput"]>>[0], requestOptions?: RequestOptions) =>
        channel((options) => sdk.server.elicitInput(params, { ...options, ...requestOptions })),
    }),
  };
}

/**
 * Runs a handler inside its ambient context, which work it starts in the background keeps:
 * 1. `getCurrentToolContext()` returns the context from anywhere in the call stack
 * 2. `logger.*()` calls are forwarded as MCP notifications/message
 */
export function runInRequestContext<T>(
  context: ToolContext,
  extra: SdkRequestExtra,
  sendMcpLog: McpLogSender | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const runInToolContext = () => runWithToolContext(context, run);
  if (!sendMcpLog) return runInToolContext();

  // Identity label for the log prefix (username convention on auth.extra; else clientId).
  const userLabel = authUsername(extra.authInfo?.extra) ?? extra.authInfo?.clientId;
  return withExtendedContext(
    {
      sendMcpLog,
      requestId: String(extra.requestId),
      ...(extra.sessionId && { sessionId: extra.sessionId }),
      ...(userLabel && { user: userLabel }),
    },
    runInToolContext,
  );
}
