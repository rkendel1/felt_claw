import type { callGateway } from "../../../gateway/call.js";
import type {
  ContextEngineSubagentEndedParams,
  SubagentRunRecord,
} from "./subagent-registry.types.js";
import { deleteSubagentSessionForCleanup } from "./subagent-session-cleanup.js";
import {
  loadSubagentSessionEntry,
  type SubagentSessionStoreCache,
} from "./subagent-session-reconciliation.js";

type FrozenSubagentSweepSessionIdentity = {
  sessionId: string;
  lifecycleRevision: string;
};

/** Skip expiry sessions.delete only after a successful delete, not bookkeeping. */
export function isDeleteCleanupReceiptAlreadySessionDeleted(entry: SubagentRunRecord): boolean {
  return entry.cleanup === "delete" && typeof entry.deleteCleanupCompletedAt === "number";
}

function freezeSubagentSweepSessionIdentity(
  childSessionKey: string,
  storeCache: SubagentSessionStoreCache,
): FrozenSubagentSweepSessionIdentity | undefined {
  const sessionEntry = loadSubagentSessionEntry({ childSessionKey, storeCache });
  const sessionId = sessionEntry?.sessionId?.trim();
  const lifecycleRevision = sessionEntry?.lifecycleRevision?.trim();
  return sessionId && lifecycleRevision ? { sessionId, lifecycleRevision } : undefined;
}

export async function deleteOrMarkMissingSubagentSweepSession(params: {
  callGateway: typeof callGateway;
  childSessionKey: string;
  storeCache: SubagentSessionStoreCache;
}): Promise<"deleted" | "changed" | "missing"> {
  const identity = freezeSubagentSweepSessionIdentity(params.childSessionKey, params.storeCache);
  if (!identity) {
    return "missing";
  }
  return await deleteSubagentSweepSession({
    callGateway: params.callGateway,
    childSessionKey: params.childSessionKey,
    identity,
  });
}

async function deleteSubagentSweepSession(params: {
  callGateway: typeof callGateway;
  childSessionKey: string;
  identity: FrozenSubagentSweepSessionIdentity;
}): Promise<"deleted" | "changed"> {
  let failure: unknown;
  const outcome = await deleteSubagentSessionForCleanup({
    callGateway: params.callGateway,
    childSessionKey: params.childSessionKey,
    expectedSessionId: params.identity.sessionId,
    expectedLifecycleRevision: params.identity.lifecycleRevision,
    onError: (error) => {
      failure = error;
    },
  });
  if (outcome === "failed") {
    throw failure;
  }
  return outcome;
}

export function sweptSubagentContext(entry: SubagentRunRecord): ContextEngineSubagentEndedParams {
  return {
    childSessionKey: entry.childSessionKey,
    reason: "swept",
    agentDir: entry.agentDir,
    workspaceDir: entry.workspaceDir,
  };
}
