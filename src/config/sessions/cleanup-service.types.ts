import type {
  SessionDiskBudgetSweepResult,
  SessionUnreferencedArtifactSweepResult,
} from "./disk-budget.js";
import type { ResolvedSessionMaintenanceConfig } from "./store-maintenance.js";
import type { SessionStoreSelectionOptions, SessionStoreTarget } from "./targets.js";
import type { SessionEntry } from "./types.js";

export type SessionCleanupAction =
  | "keep"
  | "archive-dashboard"
  | "prune-missing"
  | "prune-model-run"
  | "prune-stale"
  | "cap-overflow"
  | "retire-dm-scope";

export type SessionsCleanupOptions = SessionStoreSelectionOptions & {
  dryRun?: boolean;
  enforce?: boolean;
  activeKey?: string;
  json?: boolean;
  fixMissing?: boolean;
  fixDmScope?: boolean;
};

export type SessionCleanupSummary = {
  agentId: string;
  storePath: string;
  mode: ResolvedSessionMaintenanceConfig["mode"];
  dryRun: boolean;
  beforeCount: number;
  afterCount: number;
  missing: number;
  dmScopeRetired: number;
  modelRunPruned: number;
  archived?: number;
  pruned: number;
  capped: number;
  unreferencedArtifacts: SessionUnreferencedArtifactSweepResult;
  diskBudget: SessionDiskBudgetSweepResult | null;
  wouldMutate: boolean;
  applied?: true;
  appliedCount?: number;
};

export type SessionsCleanupResult =
  | SessionCleanupSummary
  | {
      allAgents: true;
      mode: ResolvedSessionMaintenanceConfig["mode"];
      dryRun: boolean;
      stores: SessionCleanupSummary[];
      partialError?: {
        failingAgentId: string;
        failingStorePath: string;
        message: string;
        lifecycleCommitted?: boolean;
      };
    };

export type SessionsCleanupRunResult = {
  mode: ResolvedSessionMaintenanceConfig["mode"];
  dryRun: boolean;
  previewResults: Array<{
    summary: SessionCleanupSummary;
    beforeStore: Record<string, SessionEntry>;
    missingKeys: Set<string>;
    modelRunPrunedKeys: Set<string>;
    archivedKeys?: Set<string>;
    staleKeys: Set<string>;
    cappedKeys: Set<string>;
    dmScopeRetiredKeys: Set<string>;
  }>;
  appliedSummaries: SessionCleanupSummary[];
};

export class SessionsCleanupPartialError extends Error {
  readonly mode: ResolvedSessionMaintenanceConfig["mode"];
  readonly previewResults: SessionsCleanupRunResult["previewResults"];
  readonly appliedSummaries: SessionCleanupSummary[];
  readonly failingTarget: SessionStoreTarget;
  readonly lifecycleCommitted: boolean;

  constructor(params: {
    mode: ResolvedSessionMaintenanceConfig["mode"];
    previewResults: SessionsCleanupRunResult["previewResults"];
    appliedSummaries: SessionCleanupSummary[];
    failingTarget: SessionStoreTarget;
    cause: unknown;
    lifecycleCommitted?: boolean;
  }) {
    const causeMessage =
      params.cause instanceof Error ? params.cause.message : String(params.cause);
    super(
      `Session cleanup failed for target agent '${params.failingTarget.agentId}': ${causeMessage}`,
      { cause: params.cause },
    );
    this.name = "SessionsCleanupPartialError";
    this.mode = params.mode;
    this.previewResults = params.previewResults;
    this.appliedSummaries = params.appliedSummaries;
    this.failingTarget = params.failingTarget;
    this.lifecycleCommitted = Boolean(params.lifecycleCommitted);
  }
}
