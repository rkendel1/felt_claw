import fs from "node:fs";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import type {
  SessionCleanupAction,
  SessionCleanupSummary,
  SessionsCleanupResult,
} from "./cleanup-service.types.js";
import { inspectTranscriptEventsSync, listSessionEntriesCore } from "./session-accessor.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";
import type { ResolvedSessionMaintenanceConfig } from "./store-maintenance.js";
import type { SessionStoreTarget } from "./targets.js";
import type { SessionEntry } from "./types.js";

export function resolveCleanupSqlitePath(target: SessionStoreTarget): string {
  return (
    resolveSqliteTargetFromSessionStorePath(target.storePath, { agentId: target.agentId }).path ??
    resolveOpenClawAgentSqlitePath({ agentId: target.agentId })
  );
}

export function loadCleanupSessionStore(
  target: SessionStoreTarget,
  options: { createIfMissing?: boolean } = {},
): Record<string, SessionEntry> {
  if (options.createIfMissing !== true && !fs.existsSync(resolveCleanupSqlitePath(target))) {
    return {};
  }
  return Object.fromEntries(
    listSessionEntriesCore({
      agentId: target.agentId,
      storePath: target.storePath,
    }).map(({ sessionKey, entry }) => [sessionKey, entry]),
  );
}

function isTranscriptMessageRole(role: unknown): boolean {
  return (
    role === "user" ||
    role === "assistant" ||
    role === "tool" ||
    role === "toolResult" ||
    role === "system"
  );
}

function isTranscriptMessageRecord(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  // SAFETY: checked typeof entry === "object" and truthiness above
  const record = entry as { message?: unknown; role?: unknown; type?: unknown };
  if (record.type === "message") {
    return true;
  }
  if (
    record.type === undefined &&
    record.message &&
    typeof record.message === "object" &&
    // SAFETY: checked typeof record.message === "object" and truthiness
    isTranscriptMessageRole((record.message as { role?: unknown }).role)
  ) {
    return true;
  }
  return record.type === undefined && isTranscriptMessageRole(record.role);
}

export function inspectConfirmedMessageFreeTranscript(params: {
  sessionId: string;
  sessionKey: string;
  storePath: string;
}) {
  try {
    const inspection = inspectTranscriptEventsSync(params);
    return inspection.events.some(isTranscriptMessageRecord) ? undefined : inspection;
  } catch {
    return undefined;
  }
}

/** Resolves the action label for one session key from cleanup key sets. */
export function resolveSessionCleanupAction(params: {
  key: string;
  missingKeys: Set<string>;
  modelRunPrunedKeys: Set<string>;
  archivedKeys?: Set<string>;
  staleKeys: Set<string>;
  cappedKeys: Set<string>;
  dmScopeRetiredKeys: Set<string>;
}): SessionCleanupAction {
  if (params.dmScopeRetiredKeys.has(params.key)) {
    return "retire-dm-scope";
  }
  if (params.missingKeys.has(params.key)) {
    return "prune-missing";
  }
  if (params.modelRunPrunedKeys.has(params.key)) {
    return "prune-model-run";
  }
  if (params.archivedKeys?.has(params.key)) {
    return "archive-dashboard";
  }
  if (params.staleKeys.has(params.key)) {
    return "prune-stale";
  }
  if (params.cappedKeys.has(params.key)) {
    return "cap-overflow";
  }
  return "keep";
}

function isMainScopeStaleDirectSessionKey(params: {
  cfg: OpenClawConfig;
  targetAgentId: string;
  key: string;
  activeKey?: string;
}): boolean {
  if ((params.cfg.session?.dmScope ?? "main") !== "main") {
    return false;
  }
  if (params.activeKey && params.key === params.activeKey) {
    return false;
  }
  const parsed = parseAgentSessionKey(params.key);
  if (!parsed || normalizeAgentId(parsed.agentId) !== normalizeAgentId(params.targetAgentId)) {
    return false;
  }
  const parts = parsed.rest.split(":");
  if (parts[0] === "agent") {
    return false;
  }
  return (
    (parts.length === 2 && parts[0] === "direct" && Boolean(parts[1])) ||
    (parts.length === 3 && Boolean(parts[0]) && parts[1] === "direct" && Boolean(parts[2])) ||
    (parts.length === 4 &&
      Boolean(parts[0]) &&
      Boolean(parts[1]) &&
      parts[2] === "direct" &&
      Boolean(parts[3]))
  );
}

export function retireMainScopeDirectSessionEntries(params: {
  cfg: OpenClawConfig;
  store: Record<string, SessionEntry>;
  targetAgentId: string;
  activeKey?: string;
  onRetired?: (key: string, entry: SessionEntry) => void;
}): number {
  let retired = 0;
  for (const [key, entry] of Object.entries(params.store)) {
    if (entry.archivedAt !== undefined) {
      continue;
    }
    if (
      isMainScopeStaleDirectSessionKey({
        cfg: params.cfg,
        targetAgentId: params.targetAgentId,
        key,
        activeKey: params.activeKey,
      })
    ) {
      params.onRetired?.(key, entry);
      delete params.store[key];
      retired += 1;
    }
  }
  return retired;
}

export function serializeSessionCleanupResult(params: {
  mode: ResolvedSessionMaintenanceConfig["mode"];
  dryRun: boolean;
  summaries: SessionCleanupSummary[];
  partialError?: {
    failingAgentId: string;
    failingStorePath: string;
    message: string;
    lifecycleCommitted?: boolean;
  };
}): SessionsCleanupResult {
  const summaries = params.summaries.map((summary) => ({
    ...summary,
    storePath: resolveSqliteTargetFromSessionStorePath(summary.storePath, {
      agentId: summary.agentId,
    }).path,
  }));
  if (summaries.length === 1 && !params.partialError) {
    const single = summaries[0];
    if (single) {
      return single;
    }
  }
  return {
    allAgents: true,
    mode: params.mode,
    dryRun: params.dryRun,
    stores: summaries,
    ...(params.partialError
      ? {
          partialError: {
            failingAgentId: params.partialError.failingAgentId,
            failingStorePath: resolveSqliteTargetFromSessionStorePath(
              params.partialError.failingStorePath,
              { agentId: params.partialError.failingAgentId },
            ).path,
            message: params.partialError.message,
            ...(params.partialError.lifecycleCommitted !== undefined
              ? { lifecycleCommitted: params.partialError.lifecycleCommitted }
              : {}),
          },
        }
      : {}),
  };
}
