import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { loadCronStore, saveCronStore } from "../../../cron/store.js";
import type { CronJob } from "../../../cron/types.js";
import { applyLegacyCronStoreRepair, loadLegacyCronRepairState } from "./legacy-repair.js";

let tempRoot: string | undefined;

afterEach(async () => {
  if (tempRoot) {
    await fs.rm(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  }
});

it("projects a canonical agent-less row through the runtime default", async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-cron-owner-projection-"));
  const storePath = path.join(tempRoot, "cron", "jobs.json");
  await saveCronStore(storePath, {
    version: 1,
    jobs: [
      {
        id: "dynamic-default",
        name: "Dynamic default",
        enabled: true,
        createdAtMs: 1,
        updatedAtMs: 1,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "run" },
        state: {},
      },
    ],
  });

  const cfg = {
    cron: { store: storePath },
    agents: { entries: { ops: {} } },
  } as OpenClawConfig;
  const state = await loadLegacyCronRepairState({ cfg, storePath, readOnly: true });

  expect(state?.projectedOwnersByJobId.get("dynamic-default")).toEqual({
    kind: "runtime-default",
    agentId: "ops",
  });
  expect(state?.rawJobs[0]?.agentId).toBeUndefined();
});

function job(id: string): CronJob {
  return {
    id,
    name: id,
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "run" },
    state: {},
  };
}

it("refuses to rewrite cron rows committed by another writer after the repair snapshot", async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-cron-repair-epoch-"));
  const storePath = path.join(tempRoot, "cron", "jobs.json");
  await saveCronStore(storePath, {
    version: 1,
    jobs: [{ ...job("job-a"), notify: true } as CronJob],
  });
  const cfg = { cron: { store: storePath } } as OpenClawConfig;
  const state = expectDefined(
    await loadLegacyCronRepairState({ cfg, storePath }),
    "repair state for a store with a legacy notify marker",
  );
  await saveCronStore(storePath, { version: 1, jobs: [job("job-a"), job("job-c")] });

  const result = await applyLegacyCronStoreRepair({ cfg, state });

  expect(result.warnings).toEqual([expect.stringContaining("changed while doctor was waiting")]);
  expect((await loadCronStore(storePath)).jobs.map((entry) => entry.id)).toEqual([
    "job-a",
    "job-c",
  ]);
});

it("refuses a legacy JSON import when rows were committed after the repair snapshot", async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-cron-repair-epoch-legacy-"));
  const storePath = path.join(tempRoot, "cron", "jobs.json");
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  await fs.writeFile(storePath, JSON.stringify({ version: 1, jobs: [job("job-legacy")] }));
  const cfg = { cron: { store: storePath } } as OpenClawConfig;
  const state = expectDefined(
    await loadLegacyCronRepairState({ cfg, storePath }),
    "repair state for a legacy JSON store",
  );
  await saveCronStore(storePath, { version: 1, jobs: [job("job-c")] });

  const result = await applyLegacyCronStoreRepair({ cfg, state });

  expect(result.warnings).toEqual([expect.stringContaining("changed while doctor was waiting")]);
  expect((await loadCronStore(storePath)).jobs.map((entry) => entry.id)).toEqual(["job-c"]);
});
