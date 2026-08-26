/** In-memory binding store helpers for Codex app-server tests. */
export * from "./session-binding.js";
import type {
  PluginBlobStore,
  PluginStateSyncKeyedStore,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import { resolveCodexSupervisionAppServerRuntimeOptions } from "./config.js";
import { buildCodexAppServerConnectionFingerprint } from "./plugin-app-cache-key.js";
import {
  bindingStoreKey,
  createCodexAppServerBindingStore,
  type CodexAgentWorkspaceInstructionSnapshotMetadata,
  type CodexAppServerBindingStore,
  type CodexAppServerThreadBinding,
  type StoredCodexAppServerBinding,
} from "./session-binding.js";

type TestWorkspaceInstructionBlobStore = Pick<
  PluginBlobStore<CodexAgentWorkspaceInstructionSnapshotMetadata>,
  "delete" | "entries" | "lookup" | "registerIfAbsent"
>;

function createCodexTestWorkspaceInstructionSnapshotLock() {
  let tail = Promise.resolve();
  return async <T>(run: () => Promise<T>): Promise<T> => {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await run();
    } finally {
      release();
    }
  };
}

export function createCodexTestWorkspaceInstructionBlobs(): {
  clear: () => void;
  store: TestWorkspaceInstructionBlobStore;
} {
  const values = new Map<
    string,
    { bytes: Uint8Array; metadata: CodexAgentWorkspaceInstructionSnapshotMetadata }
  >();
  return {
    clear: () => values.clear(),
    store: {
      async registerIfAbsent(key, bytes, metadata) {
        if (values.has(key)) {
          return false;
        }
        values.set(key, { bytes: Uint8Array.from(bytes), metadata });
        return true;
      },
      async lookup(key) {
        const value = values.get(key);
        return value
          ? {
              key,
              bytes: Uint8Array.from(value.bytes),
              metadata: value.metadata,
              sizeBytes: value.bytes.byteLength,
              createdAt: 0,
            }
          : undefined;
      },
      async entries() {
        return [...values].map(([key, value]) => ({
          key,
          metadata: value.metadata,
          sizeBytes: value.bytes.byteLength,
          createdAt: 0,
        }));
      },
      async delete(key) {
        return values.delete(key);
      },
    },
  };
}

export function createCodexTestBindingStateStore(): PluginStateSyncKeyedStore<StoredCodexAppServerBinding> {
  const values = new Map<string, StoredCodexAppServerBinding>();
  return {
    register(key, value) {
      values.set(key, value);
    },
    registerIfAbsent(key, value) {
      if (values.has(key)) {
        return false;
      }
      values.set(key, value);
      return true;
    },
    update(key, updateValue) {
      const next = updateValue(values.get(key));
      if (next === undefined) {
        return false;
      }
      values.set(key, next);
      return true;
    },
    lookup: (key) => values.get(key),
    consume(key) {
      const value = values.get(key);
      values.delete(key);
      return value;
    },
    delete: (key) => values.delete(key),
    entries: () => [...values].map(([key, value]) => ({ key, value, createdAt: 0 })),
    clear: () => values.clear(),
  };
}

export function createCodexTestBindingStore(): CodexAppServerBindingStore {
  const blobs = createCodexTestWorkspaceInstructionBlobs();
  return createCodexAppServerBindingStore(createCodexTestBindingStateStore(), {
    workspaceInstructionBlobs: blobs.store,
    withWorkspaceInstructionSnapshotLock: createCodexTestWorkspaceInstructionSnapshotLock(),
  });
}

export function buildCodexSupervisionTestConnectionFingerprint(
  pluginConfig: unknown = { supervision: { enabled: true } },
): string {
  return buildCodexAppServerConnectionFingerprint(
    resolveCodexSupervisionAppServerRuntimeOptions({
      pluginConfig,
      env: {},
      requirementsToml: null,
    }),
  );
}

const sharedStateStore = createCodexTestBindingStateStore();
const sharedWorkspaceInstructionBlobs = createCodexTestWorkspaceInstructionBlobs();
export const testCodexAppServerBindingStore = createCodexAppServerBindingStore(sharedStateStore, {
  workspaceInstructionBlobs: sharedWorkspaceInstructionBlobs.store,
  withWorkspaceInstructionSnapshotLock: createCodexTestWorkspaceInstructionSnapshotLock(),
});
const testSessionIdentities = new Map<
  string,
  { agentId: string; sessionId: string; sessionKey?: string }
>();

export function resetCodexTestBindingStore(): void {
  sharedStateStore.clear();
  sharedWorkspaceInstructionBlobs.clear();
  testSessionIdentities.clear();
}

export function registerCodexTestSessionIdentity(
  locator: string,
  sessionId: string,
  sessionKey?: string,
  agentId = "main",
): void {
  const previousKey = bindingStoreKey(testIdentity(locator));
  testSessionIdentities.set(locator, {
    agentId,
    sessionId,
    ...(sessionKey ? { sessionKey } : {}),
  });
  const nextKey = bindingStoreKey(testIdentity(locator));
  if (previousKey !== nextKey) {
    const value = sharedStateStore.lookup(previousKey);
    if (value) {
      sharedStateStore.register(nextKey, { ...value, sessionId });
      sharedStateStore.delete(previousKey);
    }
  }
}

export function seedCodexTestBinding(locator: string, binding: CodexAppServerThreadBinding): void {
  sharedStateStore.register(bindingStoreKey(testIdentity(locator)), {
    version: 1,
    state: "active",
    binding,
  });
}

function testIdentity(locator: string) {
  const identity = testSessionIdentities.get(locator);
  return {
    kind: "session" as const,
    agentId: identity?.agentId ?? "main",
    sessionId: identity?.sessionId ?? locator,
    ...(identity?.sessionKey ? { sessionKey: identity.sessionKey } : {}),
  };
}

export async function readCodexAppServerBinding(
  sessionId: string,
  _lookup?: unknown,
): Promise<CodexAppServerThreadBinding | undefined> {
  return await testCodexAppServerBindingStore.read(testIdentity(sessionId));
}

export async function writeCodexAppServerBinding(
  sessionId: string,
  binding: CodexAppServerThreadBinding,
  _lookup?: unknown,
): Promise<void> {
  await testCodexAppServerBindingStore.mutate(testIdentity(sessionId), { kind: "set", binding });
}

export async function clearCodexAppServerBindingForThread(
  sessionId: string,
  threadId: string,
): Promise<boolean> {
  return await testCodexAppServerBindingStore.mutate(testIdentity(sessionId), {
    kind: "clear",
    threadId,
  });
}
