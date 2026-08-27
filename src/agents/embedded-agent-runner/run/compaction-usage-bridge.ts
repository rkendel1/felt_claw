// Internal, owner-bound channel for compaction summarization usage.
//
// Accounting details must not leak into the public ContextEngine /
// agent-harness result contracts (maintainer review guidance): provider usage
// from compaction LLM calls travels through this private bridge, attached to
// the run's `runtimeContext` (a `Record<string, unknown>`), instead of being
// carried on exported result shapes. Third-party context engines that
// implement `compact()` themselves do not attach a bridge and simply keep
// their usage in their own accounting.
import type { ContextEngineRuntimeContext } from "../../../context-engine/types.js";
import type { NormalizedUsage } from "../../usage.js";

export interface CompactionUsageBridge {
  /** Usage recorded by the summarization calls that ran during this compaction. */
  usage?: NormalizedUsage;
  record(usage: NormalizedUsage): void;
}

export const COMPACTION_USAGE_BRIDGE_KEY = "__openclawCompactionUsageBridge" as const;

export function createCompactionUsageBridge(): CompactionUsageBridge {
  let usage: NormalizedUsage | undefined;
  return {
    get usage() {
      return usage;
    },
    record(next: NormalizedUsage) {
      usage = next;
    },
  };
}

export function attachCompactionUsageBridge(
  runtimeContext: ContextEngineRuntimeContext,
  bridge: CompactionUsageBridge,
): void {
  (runtimeContext as Record<string, unknown>)[COMPACTION_USAGE_BRIDGE_KEY] = bridge;
}

/** Read the bridge that the run attached to its runtime context, if any. */
export function readCompactionUsageBridge(
  params: Record<string, unknown> | undefined,
): CompactionUsageBridge | undefined {
  const bridge = params?.[COMPACTION_USAGE_BRIDGE_KEY];
  if (
    typeof bridge === "object" &&
    bridge !== null &&
    typeof (bridge as CompactionUsageBridge).record === "function"
  ) {
    return bridge as CompactionUsageBridge;
  }
  return undefined;
}
