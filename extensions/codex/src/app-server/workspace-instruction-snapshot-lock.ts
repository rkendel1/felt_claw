/** Cross-process serialization for linked Codex binding rows and instruction blobs. */
import path from "node:path";
import { withFileLock, type FileLockOptions } from "openclaw/plugin-sdk/file-lock";

const CODEX_WORKSPACE_INSTRUCTION_SNAPSHOT_LOCK_OPTIONS: FileLockOptions = {
  retries: { retries: 75, factor: 1, minTimeout: 1_000, maxTimeout: 1_000 },
  stale: 120_000,
  // Reclaim only an unchanged lock whose PID is definitely dead or reused.
  // A live or suspended owner is never displaced based on age alone.
  staleRecovery: "remove-if-unchanged",
};

/** One lock target per OpenClaw state root covers every Codex binding/blob facade. */
export function resolveCodexWorkspaceInstructionSnapshotLockTarget(stateDir: string): string {
  return path.join(stateDir, ".codex-workspace-instruction-snapshots");
}

/** Creates the shared critical section used for snapshot publication, reads, and cleanup. */
export function createCodexWorkspaceInstructionSnapshotLock(lockTarget: string) {
  return async <T>(run: () => Promise<T>): Promise<T> =>
    await withFileLock(lockTarget, CODEX_WORKSPACE_INSTRUCTION_SNAPSHOT_LOCK_OPTIONS, run);
}
