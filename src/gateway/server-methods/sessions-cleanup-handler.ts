import {
  ErrorCodes,
  errorShape,
  validateSessionsCleanupParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  runSessionsCleanup,
  serializeSessionCleanupResult,
  type SessionCleanupSummary,
  SessionsCleanupPartialError,
} from "../../config/sessions.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { emitSessionsChanged } from "./session-change-event.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";
import { assertValidParams } from "./validation.js";

export async function handleSessionsCleanupRequest({
  params,
  respond,
  context,
}: {
  params: unknown;
  respond: RespondFn;
  context: GatewayRequestContext;
}): Promise<void> {
  if (!assertValidParams(params, validateSessionsCleanupParams, "sessions.cleanup", respond)) {
    return;
  }
  const notifySummaries = (summaries: SessionCleanupSummary[]) => {
    for (const summary of summaries) {
      emitSessionsChanged(context, { reason: "cleanup", sessionKey: undefined });
      if (summary.wouldMutate) {
        context.logGateway.debug(
          `sessions.cleanup applied ${summary.storePath}: ${summary.beforeCount} -> ${summary.afterCount}`,
        );
      }
    }
  };
  try {
    const { mode, appliedSummaries } = await runSessionsCleanup({
      cfg: context.getRuntimeConfig(),
      opts: {
        agent: params.agent,
        allAgents: params.allAgents,
        enforce: params.enforce,
        activeKey: params.activeKey,
        fixMissing: params.fixMissing,
        fixDmScope: params.fixDmScope,
      },
    });
    respond(
      true,
      serializeSessionCleanupResult({ mode, dryRun: false, summaries: appliedSummaries }),
    );
    notifySummaries(appliedSummaries);
  } catch (error) {
    if (error instanceof SessionsCleanupPartialError) {
      const result = serializeSessionCleanupResult({
        mode: error.mode,
        dryRun: false,
        summaries: error.appliedSummaries,
        partialError: {
          failingAgentId: error.failingTarget.agentId,
          failingStorePath: error.failingTarget.storePath,
          message: error.message,
          lifecycleCommitted: error.lifecycleCommitted,
        },
      });
      respond(true, result);
      notifySummaries(error.appliedSummaries);
      if (error.lifecycleCommitted) {
        emitSessionsChanged(context, { reason: "cleanup", sessionKey: undefined });
        context.logGateway.debug(
          `sessions.cleanup applied ${error.failingTarget.storePath} (failing publication)`,
        );
      }
      return;
    }
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error)));
  }
}
