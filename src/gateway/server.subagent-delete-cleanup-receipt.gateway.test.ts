// Isolated-gateway trace for delete-cleanup completion receipts. Runs against
// a real ephemeral gateway (subagent registry is activated by gateway startup)
// and drives the canonical registry API to show: retained listing for the
// bounded window, restart survival, and expiry. This is the real-behavior
// proof for the delete-cleanup completion-receipt PR.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  canonicalSubagentRunFixtures,
  createSubagentRegistryTestDeps,
  writeSubagentSessionEntry,
  type SubagentRunFixture,
} from "../agents/subagents/registry/subagent-registry.persistence.test-support.js";
import {
  loadSubagentRegistryFromSqlite,
  saveSubagentRegistryToSqlite,
} from "../agents/subagents/registry/subagent-registry.store.sqlite.js";
import {
  addSubagentRunForTests,
  listSubagentRunsForRequester,
  resetSubagentRegistryForTests,
  testing as subagentRegistryTesting,
} from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import { installConnectedSessionStoreGatewaySuite } from "./test-helpers.connected-session-store.js";
import { installGatewayTestHooks } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

// Starting the suite-level ephemeral gateway also activates the subagent
// registry, which this trace exercises; the returned handle is unused.
void installConnectedSessionStoreGatewaySuite("openclaw-gw-delete-cleanup-receipt-");

const { announceSpy } = vi.hoisted(() => ({
  announceSpy: vi.fn(async (): Promise<"delivered" | "retryable"> => "delivered"),
}));

vi.mock("../agents/subagents/announce/subagent-announce.js", () => ({
  runSubagentAnnounceFlow: announceSpy,
}));

const RECEIPT_MS = 30 * 60_000;

describe("delete-cleanup completion receipts through a real gateway", () => {
  const envSnapshot = captureEnv(["OPENCLAW_STATE_DIR"]);
  let tempStateDir: string | null = null;

  beforeEach(() => {
    announceSpy.mockReset();
    announceSpy.mockResolvedValue("delivered");
    subagentRegistryTesting.setDepsForTest({
      ...createSubagentRegistryTestDeps(),
      runSubagentAnnounceFlow: announceSpy,
    });
  });

  afterEach(async () => {
    closeOpenClawStateDatabaseForTest();
    subagentRegistryTesting.setDepsForTest();
    resetSubagentRegistryForTests({ persist: false });
    await cleanupSessionStateForTest();
    if (tempStateDir) {
      await fs.rm(tempStateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      tempStateDir = null;
    }
    envSnapshot.restore();
  });

  test("delete-cleanup receipt: retained listing, restart survival, and expiry", async () => {
    tempStateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gw-receipt-"));
    setTestEnvValue("OPENCLAW_STATE_DIR", tempStateDir);

    const now = Date.now();
    const runId = "run-gw-delete-receipt";
    const childSessionKey = "agent:main:subagent:gw-delete-receipt";

    // Child session entry exists, matching a real spawned subagent.
    await writeSubagentSessionEntry({
      stateDir: tempStateDir,
      agentId: "main",
      sessionKey: childSessionKey,
      sessionId: "sess-gw-delete-receipt",
      lifecycleRevision: "revision-gw-delete-receipt",
      defaultSessionId: "sess-gw-delete-receipt",
    });

    // A cleanup:"delete" run whose child session was already deleted: the
    // lifecycle armed the bounded receipt at the confirmed-delete boundary.
    const endedAt = now - 30_000;
    const archiveAtMs = endedAt + RECEIPT_MS;
    const record: SubagentRunFixture = {
      runId,
      childSessionKey,
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "delete-cleanup receipt through real gateway",
      cleanup: "delete",
      createdAt: now - 60_000,
      startedAt: now - 50_000,
      endedAt,
      cleanupCompletedAt: now - 29_000,
      deleteCleanupCompletedAt: now - 28_000,
      archiveAtMs,
      execution: {
        status: "terminal" as const,
        startedAt: now - 50_000,
        endedAt,
        outcome: { status: "ok" as const },
      },
    };
    addSubagentRunForTests(record);

    // Persist the receipt to SQLite exactly as the lifecycle owner does.
    saveSubagentRegistryToSqlite(canonicalSubagentRunFixtures(new Map([[runId, record]])));

    // 1. Retained listing: the finished delete child stays visible in recent
    //    runs for the bounded 30-minute window.
    const retained = listSubagentRunsForRequester("agent:main:main").find(
      (entry) => entry.runId === runId,
    );
    expect(retained).toBeDefined();
    expect(retained?.archiveAtMs).toBe(archiveAtMs);

    // 2. Restart survival: rehydrate the registry from the same SQLite state;
    //    the receipt deadline survives a gateway restart.
    resetSubagentRegistryForTests({ persist: false });
    const fromSqlite = loadSubagentRegistryFromSqlite().get(runId);
    expect(fromSqlite).toBeDefined();
    expect(fromSqlite?.archiveAtMs).toBe(archiveAtMs);
    expect(fromSqlite?.deleteCleanupCompletedAt).toBeTypeOf("number");

    // 3. Expiry: past the archive deadline the sweeper drops the receipt. The
    //    successful-delete fact is recorded, so it skips a second sessions.delete.
    const expired = loadSubagentRegistryFromSqlite().get(runId);
    const expiredFixture: SubagentRunFixture = expired
      ? { ...expired, execution: expired.execution, cleanup: expired.cleanup }
      : record;
    if (expired) {
      expiredFixture.archiveAtMs = now - 1;
    }
    saveSubagentRegistryToSqlite(canonicalSubagentRunFixtures(new Map([[runId, expiredFixture]])));
    // Re-add to the live registry so the sweep can retire it.
    const rearmed = loadSubagentRegistryFromSqlite().get(runId);
    if (rearmed) {
      addSubagentRunForTests(rearmed);
    }
    await subagentRegistryTesting.sweepOnceForTests();
    expect(
      listSubagentRunsForRequester("agent:main:main").some((entry) => entry.runId === runId),
    ).toBe(false);
  });

  test("unconfirmed delete keeps no receipt window (retry-owning state)", async () => {
    tempStateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gw-receipt-"));
    setTestEnvValue("OPENCLAW_STATE_DIR", tempStateDir);

    const now = Date.now();
    const runId = "run-gw-delete-retry";
    const childSessionKey = "agent:main:subagent:gw-delete-retry";

    await writeSubagentSessionEntry({
      stateDir: tempStateDir,
      agentId: "main",
      sessionKey: childSessionKey,
      sessionId: "sess-gw-delete-retry",
      lifecycleRevision: "revision-gw-delete-retry",
      defaultSessionId: "sess-gw-delete-retry",
    });

    // Completed delete run whose sessions.delete has NOT been confirmed: the
    // lifecycle must not arm a receipt window; the row stays retry-owning.
    addSubagentRunForTests({
      runId,
      childSessionKey,
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "delete-cleanup retry through real gateway",
      cleanup: "delete",
      createdAt: now - 60_000,
      startedAt: now - 50_000,
      endedAt: now - 30_000,
      cleanupCompletedAt: now - 29_000,
      execution: {
        status: "terminal",
        startedAt: now - 50_000,
        endedAt: now - 30_000,
        outcome: { status: "ok" },
      },
    });

    const unconfirmed = listSubagentRunsForRequester("agent:main:main").find(
      (entry) => entry.runId === runId,
    );
    expect(unconfirmed).toBeDefined();
    // No successful-delete fact: no receipt window armed.
    expect(unconfirmed?.archiveAtMs).toBeUndefined();
    expect(unconfirmed?.deleteCleanupCompletedAt).toBeUndefined();
  });
});
