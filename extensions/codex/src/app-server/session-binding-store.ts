/** Lazy store facade that keeps binding schema/auth code off plugin startup. */
import type {
  PluginBlobStore,
  PluginStateSyncKeyedStore,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  createCodexManagedThreadStore,
  type CodexManagedThreadStore,
  type StoredCodexManagedThread,
} from "./managed-thread-store.js";
import {
  CODEX_APP_SERVER_BINDING_MAX_ENTRIES,
  CODEX_APP_SERVER_BINDING_NAMESPACE,
  CODEX_APP_SERVER_WORKSPACE_INSTRUCTION_MAX_BYTES_PER_ENTRY,
  CODEX_APP_SERVER_WORKSPACE_INSTRUCTION_MAX_BYTES_PER_NAMESPACE,
  CODEX_APP_SERVER_WORKSPACE_INSTRUCTION_MAX_ENTRIES,
  CODEX_APP_SERVER_WORKSPACE_INSTRUCTION_NAMESPACE,
} from "./session-binding-meta.js";
import type {
  CodexAgentWorkspaceInstructionSnapshotMetadata,
  CodexAppServerBindingStore,
  CodexWorkspaceInstructionSnapshotLock,
  StoredCodexAppServerBinding,
} from "./session-binding.js";

export {
  CODEX_APP_SERVER_BINDING_MAX_ENTRIES,
  CODEX_APP_SERVER_BINDING_NAMESPACE,
  CODEX_APP_SERVER_WORKSPACE_INSTRUCTION_MAX_BYTES_PER_ENTRY,
  CODEX_APP_SERVER_WORKSPACE_INSTRUCTION_MAX_BYTES_PER_NAMESPACE,
  CODEX_APP_SERVER_WORKSPACE_INSTRUCTION_MAX_ENTRIES,
  CODEX_APP_SERVER_WORKSPACE_INSTRUCTION_NAMESPACE,
};
export type {
  CodexAgentWorkspaceInstructionSnapshotMetadata,
  StoredCodexAppServerBinding,
} from "./session-binding.js";

/** Defers schema compilation and auth loading until the first binding operation. */
export function createLazyCodexAppServerBindingStore(
  state: Pick<
    PluginStateSyncKeyedStore<StoredCodexAppServerBinding>,
    "entries" | "lookup" | "update"
  >,
  managedThreadState?: Pick<
    PluginStateSyncKeyedStore<StoredCodexManagedThread>,
    "entries" | "registerIfAbsent"
  >,
  workspaceInstructionBlobs?: Pick<
    PluginBlobStore<CodexAgentWorkspaceInstructionSnapshotMetadata>,
    "delete" | "entries" | "lookup" | "registerIfAbsent"
  >,
  withWorkspaceInstructionSnapshotLock?: CodexWorkspaceInstructionSnapshotLock,
): CodexAppServerBindingStore {
  if (workspaceInstructionBlobs && !withWorkspaceInstructionSnapshotLock) {
    throw new Error("Codex workspace instruction blobs require a shared snapshot lock");
  }
  if (!workspaceInstructionBlobs && withWorkspaceInstructionSnapshotLock) {
    throw new Error("Codex workspace instruction snapshot lock requires a blob store");
  }
  let resolved: Promise<CodexAppServerBindingStore> | undefined;
  const store = () =>
    (resolved ??= import("./session-binding.js").then(({ createCodexAppServerBindingStore }) =>
      workspaceInstructionBlobs && withWorkspaceInstructionSnapshotLock
        ? createCodexAppServerBindingStore(state, {
            workspaceInstructionBlobs,
            withWorkspaceInstructionSnapshotLock,
          })
        : createCodexAppServerBindingStore(state),
    ));
  const managedThreads: CodexManagedThreadStore | undefined = managedThreadState
    ? createCodexManagedThreadStore(managedThreadState)
    : undefined;
  return {
    ...(managedThreads ? { managedThreads } : {}),
    read: async (identity) => (await store()).read(identity),
    hasOtherThreadOwner: async (threadId, currentIdentity) =>
      (await store()).hasOtherThreadOwner(threadId, currentIdentity),
    mutate: async (identity, mutation) => (await store()).mutate(identity, mutation),
    prepareSessionGenerationReclaim: async (identity) =>
      (await store()).prepareSessionGenerationReclaim(identity),
    adoptSessionGeneration: async (identity, previousSessionId) =>
      (await store()).adoptSessionGeneration(identity, previousSessionId),
    resetSessionGeneration: async (identity) => (await store()).resetSessionGeneration(identity),
    retireSessionGeneration: async (identity) => (await store()).retireSessionGeneration(identity),
    withThreadArchiveFence: async (run) => (await store()).withThreadArchiveFence(run),
    withLease: async (identity, run) => (await store()).withLease(identity, run),
  };
}
