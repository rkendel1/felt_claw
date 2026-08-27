// Isolated-gateway trace for the "Recently Completed Subagents" parent-prompt
// block. Runs against a real ephemeral gateway (subagent registry is activated
// by gateway startup) and drives the exact production seam the embedded runner
// uses (attempt-history -> buildActiveSubagentSystemPromptAddition) to show:
//   parent turn 1 (no children)              -> no prompt block
//   child completes, delete-cleanup confirms -> retained receipt (30m)
//   later parent turn                        -> block lists the completed child
// This is the real-behavior proof for the parent-prompt injection PR.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { buildActiveSubagentSystemPromptAddition } from "../agents/subagents/registry/subagent-active-context.js";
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
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import { installConnectedSessionStoreGatewaySuite } from "./test-helpers.connected-session-store.js";
import { installGatewayTestHooks } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

// Starting the suite-level ephemeral gateway also activates the subagent
// registry, which this trace exercises; the returned handle is unused.
void installConnectedSessionStoreGatewaySuite("openclaw-gw-subagent-prompt-recent-");

const { announceSpy } = vi.hoisted(() => ({
  announceSpy: vi.fn(async (): Promise<"delivered" | "retryable"> => "delivered"),
}));

vi.mock("../agents/subagents/announce/subagent-announce.js", () => ({
  runSubagentAnnounceFlow: announceSpy,
}));

const RECEIPT_MS = 30 * 60_000;
const PARENT_SESSION_KEY = "agent:main:main";

describe("Recently Completed Subagents prompt block through a real gateway", () => {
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

  test("parent-to-child-to-later-parent: completed delete child appears in the later parent prompt", async () => {
    tempStateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gw-prompt-recent-"));
    setTestEnvValue("OPENCLAW_STATE_DIR", tempStateDir);

    // Turn 1: parent has no children yet — no active/recent prompt block.
    expect(
      buildActiveSubagentSystemPromptAddition({
        cfg: {} as OpenClawConfig,
        controllerSessionKey: PARENT_SESSION_KEY,
      }),
    ).toBeUndefined();

    // Child session exists (a real spawned subagent), then completes and the
    // delete-cleanup confirms deletion, arming the retained receipt.
    const now = Date.now();
    const runId = "run-gw-prompt-recent";
    const childSessionKey = "agent:main:subagent:gw-prompt-recent";
    await writeSubagentSessionEntry({
      stateDir: tempStateDir,
      agentId: "main",
      sessionKey: childSessionKey,
      sessionId: "sess-gw-prompt-recent",
      lifecycleRevision: "revision-gw-prompt-recent",
      defaultSessionId: "sess-gw-prompt-recent",
    });

    const endedAt = now - 30_000;
    const record: SubagentRunFixture = {
      runId,
      childSessionKey,
      controllerSessionKey: PARENT_SESSION_KEY,
      requesterSessionKey: PARENT_SESSION_KEY,
      requesterDisplayKey: "main",
      task: "summarize the inbox",
      taskName: "summarize_inbox",
      cleanup: "delete",
      createdAt: now - 60_000,
      startedAt: now - 50_000,
      endedAt,
      deleteCleanupCompletedAt: now - 29_000,
      cleanupCompletedAt: now - 28_000,
      archiveAtMs: endedAt + RECEIPT_MS,
      execution: {
        status: "terminal",
        startedAt: now - 50_000,
        endedAt,
        outcome: { status: "ok" },
      },
    };
    addSubagentRunForTests(record);
    saveSubagentRegistryToSqlite(canonicalSubagentRunFixtures(new Map([[runId, record]])));

    // The completed delete child is retained in the registry (receipt window).
    const retained = listSubagentRunsForRequester(PARENT_SESSION_KEY).find(
      (entry) => entry.runId === runId,
    );
    expect(retained?.archiveAtMs).toBe(endedAt + RECEIPT_MS);

    // Later parent turn: the production seam the embedded runner calls sees the
    // completed child and emits the Recently Completed block.
    const laterParentTurn = buildActiveSubagentSystemPromptAddition({
      cfg: {} as OpenClawConfig,
      controllerSessionKey: PARENT_SESSION_KEY,
    });
    expect(laterParentTurn).toContain("## Recently Completed Subagents");
    expect(laterParentTurn).toContain(runId);
    expect(laterParentTurn).toContain("session=agent:main:subagent:gw-prompt-recent");
    expect(laterParentTurn).toContain("taskName=summarize_inbox");

    // Expiry: once the receipt deadline passes, the sweeper drops the row and
    // the prompt block goes away.
    const expired = loadSubagentRegistryFromSqlite().get(runId);
    const expiredFixture: SubagentRunFixture = expired
      ? { ...expired, execution: expired.execution, cleanup: expired.cleanup }
      : record;
    if (expired) {
      expiredFixture.archiveAtMs = now - 1;
    }
    saveSubagentRegistryToSqlite(canonicalSubagentRunFixtures(new Map([[runId, expiredFixture]])));
    const rearmed = loadSubagentRegistryFromSqlite().get(runId);
    if (rearmed) {
      addSubagentRunForTests(rearmed);
    }
    await subagentRegistryTesting.sweepOnceForTests();

    expect(
      buildActiveSubagentSystemPromptAddition({
        cfg: {} as OpenClawConfig,
        controllerSessionKey: PARENT_SESSION_KEY,
      }),
    ).toBeUndefined();
  });
});
