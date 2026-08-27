import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelLegacyStateMigrationPlan } from "../channels/plugins/legacy-state-migration.types.js";
import {
  defineLegacyJsonStateMigration,
  definePluginDoctorMigrationFromPlans,
  LEGACY_JSON_MIGRATION_MAX_BYTES,
  type PluginDoctorStateMigration,
  type PluginDoctorStateMigrationContext,
} from "./runtime-doctor-migrations.js";

const runLegacyMigrationPlans = vi.hoisted(() => vi.fn());
const executorModuleLoads = vi.hoisted(() => vi.fn());

vi.mock("../infra/state-migrations.plugin-state.js", () => {
  executorModuleLoads();
  return { runLegacyMigrationPlans };
});

const migrationInput = {
  config: {},
  env: {},
  stateDir: "/state",
  oauthDir: "/oauth",
  context: { openPluginStateKeyedStore: vi.fn() } as never,
};

describe("definePluginDoctorMigrationFromPlans", () => {
  it("maps previews and delegates normalized plans to the existing executor", async () => {
    const plans: ChannelLegacyStateMigrationPlan[] = [
      {
        kind: "plugin-state-import",
        label: "Cache",
        sourcePath: "/state/cache.json",
        targetPath: "plugin state:cache",
        pluginId: "demo",
        namespace: "cache",
        maxEntries: 10,
        scopeKey: "",
        readEntries: () => [],
      },
      {
        kind: "move",
        label: "Credentials",
        sourcePath: "/oauth/creds.json",
        targetPath: "/oauth/demo/creds.json",
      },
      {
        kind: "copy",
        label: "Backup",
        sourcePath: "/state/backup.json",
        targetPath: "/state/demo/backup.json",
      },
    ];
    const migration = definePluginDoctorMigrationFromPlans({
      id: "demo-state",
      label: "Demo state",
      resolvePlans: () => plans,
    });

    await expect(migration.detectLegacyState(migrationInput)).resolves.toEqual({
      preview: [
        "- Cache: /state/cache.json",
        "- Credentials: /oauth/creds.json → /oauth/demo/creds.json",
        "- Backup: /state/backup.json → /state/demo/backup.json",
      ],
    });
    expect(executorModuleLoads).not.toHaveBeenCalled();

    runLegacyMigrationPlans.mockResolvedValueOnce({
      changes: ["migrated"],
      warnings: ["warning"],
    });
    await expect(migration.migrateLegacyState(migrationInput)).resolves.toEqual({
      changes: ["migrated"],
      warnings: ["warning"],
    });
    expect(executorModuleLoads).toHaveBeenCalledTimes(1);
    expect(runLegacyMigrationPlans).toHaveBeenCalledTimes(1);
    expect(runLegacyMigrationPlans.mock.calls[0]?.[0]).toEqual([
      { ...plans[0], stateDir: "/state" },
      plans[1],
      plans[2],
    ]);
  });

  it("returns null when no legacy plans resolve", async () => {
    const migration = definePluginDoctorMigrationFromPlans({
      id: "empty-state",
      label: "Empty state",
      resolvePlans: () => [],
    });

    await expect(migration.detectLegacyState(migrationInput)).resolves.toBeNull();
  });
});

type TestState = { value: string };

function createJsonMigration(options: { maxBytes?: number } = {}): PluginDoctorStateMigration {
  return defineLegacyJsonStateMigration<TestState>({
    id: "runtime-doctor-json-migration-test",
    label: "runtime doctor JSON test",
    resolvePath: (dir) => path.join(dir, "legacy.json"),
    parse: (value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return null;
      }
      const candidate = value as { value?: unknown };
      return typeof candidate.value === "string" ? { value: candidate.value } : null;
    },
    namespace: "runtime-doctor-json-migration-test",
    maxEntries: 1,
    ...options,
    describeEntries: () => ({
      preview: ["loaded"],
      change: () => null,
    }),
    toRows: (source) => [{ key: "state", value: source }],
  });
}

function detectParams(stateDir: string, context: PluginDoctorStateMigrationContext) {
  return {
    config: {},
    env: process.env,
    stateDir,
    oauthDir: path.join(stateDir, "oauth"),
    context,
  };
}

describe("defineLegacyJsonStateMigration", () => {
  let stateDir = "";

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-runtime-doctor-migration-"));
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  it("preserves unbounded reads when maxBytes is omitted", async () => {
    const sourcePath = path.join(stateDir, "legacy.json");
    const payload = `${JSON.stringify({ value: "ok" })}${" ".repeat(LEGACY_JSON_MIGRATION_MAX_BYTES)}`;
    await fs.writeFile(sourcePath, payload, "utf8");

    const migration = createJsonMigration();
    await expect(
      migration.detectLegacyState(detectParams(stateDir, {} as PluginDoctorStateMigrationContext)),
    ).resolves.toEqual({ preview: ["loaded"] });
  });

  it("honors an explicit maxBytes limit", async () => {
    const sourcePath = path.join(stateDir, "legacy.json");
    await fs.writeFile(sourcePath, JSON.stringify({ value: "x".repeat(256) }), "utf8");

    const migration = createJsonMigration({ maxBytes: 128 });
    await expect(
      migration.detectLegacyState(detectParams(stateDir, {} as PluginDoctorStateMigrationContext)),
    ).resolves.toEqual({
      preview: [expect.stringContaining("exceeds 128 bytes")],
    });
  });
});
