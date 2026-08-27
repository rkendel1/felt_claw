// Response-coupled webhook body reads keep a rejected connection alive until its answer is flushed.
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  closeRequestAfterResponse,
  isRequestBodyLimitError,
  readRequestBodyWithLimit,
} from "../infra/http-body.js";

export { closeRequestAfterResponse } from "../infra/http-body.js";

/**
 * Read a webhook body whose caller writes its own limit rejection.
 *
 * The generic reader destroys a rejected request, which takes the socket down before a
 * 408/413 can be flushed; pausing alone would instead leave a rejected sender free to keep
 * streaming into a request nobody reads. This keeps that response-coupled lifecycle in the
 * webhook layer: pause, mark the connection for close so the runtime flushes the caller's
 * status and then releases the socket, and rethrow the typed limit error unchanged so each
 * channel keeps its own response envelope.
 */
export async function readWebhookBodyForResponse(params: {
  /** Incoming request body stream to read. */
  req: IncomingMessage;
  /** Response that will carry the caller's limit rejection. */
  res: ServerResponse;
  /** Maximum body size in bytes. */
  maxBytes: number;
  /** Optional body read timeout in milliseconds. */
  timeoutMs?: number;
}): Promise<string> {
  try {
    return await readRequestBodyWithLimit(params.req, {
      maxBytes: params.maxBytes,
      ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
      destroyOnLimit: false,
    });
  } catch (error) {
    if (isRequestBodyLimitError(error)) {
      closeRequestAfterResponse(params.req, params.res);
    }
    throw error;
  }
}
