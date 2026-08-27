import type { GetReplyOptions } from "../auto-reply/get-reply-options.types.js";
import {
  bindSourceFinalizationPrivateOptions,
  readSourceFinalizationPrivateOptions,
} from "../auto-reply/reply/source-finalization-private.js";
import type { TurnLocalBeforeAgentFinalize } from "../auto-reply/reply/source-finalization.types.js";

export type MatrixTurnLocalBeforeAgentFinalize = TurnLocalBeforeAgentFinalize;

/**
 * Private Matrix/core bridge for one source-owned freshness gate. This is an
 * internal synchronized-runtime seam, not a supported third-party SDK contract.
 */
export function bindMatrixSourceFinalizationReplyOptions<T extends GetReplyOptions>(params: {
  replyOptions: T;
  onBeforeAgentFinalize?: MatrixTurnLocalBeforeAgentFinalize;
}): T {
  return bindSourceFinalizationPrivateOptions(params.replyOptions, {
    onBeforeAgentFinalize: params.onBeforeAgentFinalize,
    deferSourceMessageToolDelivery: true,
    retainQueuedSourceReplyDelivery: true,
  });
}

/** Reads the private Matrix policy for adapter tests and source-owned lifecycle composition. */
export function readMatrixSourceFinalizationReplyOptions(replyOptions: unknown) {
  return readSourceFinalizationPrivateOptions(replyOptions);
}
