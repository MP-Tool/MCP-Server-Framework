/**
 * Answers of the HTTP layer outside the protocol: refused and failed requests, which have to
 * read the same whichever route or middleware refuses them.
 *
 * @module server/transport/json-rpc-response
 */

import type { Response } from "express";
import { createJsonRpcError } from "../../errors/index.js";

/**
 * Answers with a JSON-RPC error, unless the answer has already begun.
 *
 * @param status - The HTTP status
 * @param code - The JSON-RPC error code
 */
export function sendJsonRpcError(res: Response, status: number, code: number, message: string): void {
  if (!res.headersSent) {
    res.status(status).json(createJsonRpcError(code, message));
  }
}
