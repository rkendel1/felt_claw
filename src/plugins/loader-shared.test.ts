import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_MEMORY_DREAMING_PLUGIN_ID } from "../memory-host-sdk/dreaming.js";
import { writeConfigMachineState } from "../state/config-machine-state.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { clearBundledDiscoveryModeMemo } from "./bundled-discovery-state.js";
import { resolvePluginCandidateInstallOwner } from "./candidate-install-owner.js";
import { normalizePluginsConfig } from "./config-state.js";
import type { PluginCandidate } from "./discovery.js";
import {
  createManifestPluginRecord,
  createPluginCandidatesFromManifestRegistry,
  resolveAuthorizedDreamingSidecar,
  validatePluginConfig,
} from "./loader-shared.js";
import { recordPluginManifestInstallOwner } from "./manifest-install-owner.js";
import type { PluginManifestRecord } from "./manifest-registry.js";

const emptyObjectSchema = {
  type: "object",
  additionalProperties: false,
  properties: {},
} as const;

function withSchemaKeyword(key: "if" | "then" | "else", value: unknown) {
  return { [key]: value };
}

const manifestRecord = {
  id: "example",
  channels: [],
  providers: [],
  cliBackends: [],
  skills: [],
  hooks: [],
  origin: "global",
  rootDir: "/plugins/example",
  source: "/plugins/example/index.js",
  manifestPath: "/plugins/example/openclaw.plugin.json",
} satisfies PluginManifestRecord;

function createRecordWithBuildVersion(openclawVersion: unknown) {
  const candidate = {
    idHint: "example",
    source: manifestRecord.source,
    rootDir: manifestRecord.rootDir,
    origin: manifestRecord.origin,
    packageManifest: {
      build: { openclawVersion },
    } as unknown as NonNullable<PluginCandidate["packageManifest"]>,
  } satisfies PluginCandidate;

  return createManifestPluginRecord({
    candidate,
    manifestRecord,
    enabled: true,
    activationState: {
      enabled: true,
      activated: true,
      explicitlyEnabled: true,
      source: "explicit",
    },
  });
}

describe("createManifestPluginRecord", () => {
  it("ignores malformed package build version metadata", () => {
    expect(createRecordWithBuildVersion(" 2026.7.2 ").builtWithOpenClawVersion).toBe("2026.7.2");
    expect(createRecordWithBuildVersion(42).builtWithOpenClawVersion).toBeUndefined();
  });
});

describe("createPluginCandidatesFromManifestRegistry", () => {
  it("preserves runtime child identity and package ownership", () => {
    const childRecord = recordPluginManifestInstallOwner(
      { ...manifestRecord, id: "example/child" },
      "example",
    );

    const candidate = createPluginCandidatesFromManifestRegistry({
      plugins: [childRecord],
      diagnostics: [],
    })[0];
    expect(candidate).toMatchObject({
      idHint: "example/child",
      effectivePluginId: "example/child",
    });
    expect(resolvePluginCandidateInstallOwner(candidate!)).toBe("example");
  });
});

describe("validatePluginConfig empty schema classification", () => {
  it("validates pattern properties instead of requiring empty config", () => {
    const schema = {
      ...emptyObjectSchema,
      patternProperties: { "^S_": { type: "string" } },
    };

    expect(validatePluginConfig({ schema, value: { S_SETTING: "configured" } })).toEqual({
      ok: true,
      value: { S_SETTING: "configured" },
    });
    expect(validatePluginConfig({ schema, value: { S_SETTING: 42 } })).toMatchObject({
      ok: false,
    });
  });

  it("validates dependent schemas instead of using the empty-config shortcut", () => {
    const result = validatePluginConfig({
      schema: {
        ...emptyObjectSchema,
        dependentSchemas: { mode: { required: ["token"] } },
      },
      value: { mode: true },
    });

    expect(result).toMatchObject({ ok: false });
    if (!result.ok) {
      expect(result.error.join(" ")).not.toContain("config must be empty");
    }
  });

  it.each([
    {
      branch: "then",
      schema: {
        ...withSchemaKeyword("if", true),
        ...withSchemaKeyword("then", { minProperties: 1 }),
      },
    },
    {
      branch: "else",
      schema: {
        ...withSchemaKeyword("if", false),
        ...withSchemaKeyword("else", { minProperties: 1 }),
      },
    },
  ])("applies an active $branch conditional", ({ schema }) => {
    expect(
      validatePluginConfig({ schema: { ...emptyObjectSchema, ...schema }, value: {} }),
    ).toMatchObject({ ok: false });
  });

  it.each([
    withSchemaKeyword("if", true),
    withSchemaKeyword("then", { minProperties: 1 }),
    withSchemaKeyword("else", { minProperties: 1 }),
  ])("keeps standalone conditional keywords on the empty-config path: %o", (keyword) => {
    expect(
      validatePluginConfig({
        schema: { ...emptyObjectSchema, ...keyword },
        value: { unexpected: true },
      }),
    ).toEqual({ ok: false, error: ["<root>: config must be empty"] });
  });
});

describe("resolveAuthorizedDreamingSidecar under bundledDiscovery compat", () => {
  afterEach(() => {
    clearBundledDiscoveryModeMemo();
  });

  it("authorizes the sidecar from the caller env's compat root, not the process root", async () => {
    // Two-root regression (#123416): an explicit-env load with compat in its
    // state root must authorize the bundled sidecar even when the process
    // root's strict allowlist would disable the selected memory plugin.
    const compatRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-sidecar-compat-")),
    );
    const plainRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-sidecar-plain-")),
    );
    const envSnapshot = captureEnv(["OPENCLAW_STATE_DIR"]);
    try {
      setTestEnvValue("OPENCLAW_STATE_DIR", compatRoot);
      writeConfigMachineState("plugins.bundledDiscovery", "compat");
      setTestEnvValue("OPENCLAW_STATE_DIR", plainRoot);
      clearBundledDiscoveryModeMemo();

      const normalized = normalizePluginsConfig({ allow: ["some-other-plugin"] });
      const manifestRegistry = {
        plugins: [
          {
            id: "memory-lancedb",
            origin: "bundled",
            kind: "memory",
            enabledByDefault: true,
          },
          {
            id: DEFAULT_MEMORY_DREAMING_PLUGIN_ID,
            origin: "bundled",
            kind: "memory",
            enabledByDefault: true,
          },
        ],
      } as Parameters<typeof resolveAuthorizedDreamingSidecar>[0]["manifestRegistry"];
      const params = {
        cfg: {},
        normalized,
        activationSource: { plugins: normalized },
        manifestRegistry,
        memorySlot: "memory-lancedb",
      } as const;

      const callerEnv = { ...process.env, OPENCLAW_STATE_DIR: compatRoot };
      expect(resolveAuthorizedDreamingSidecar({ ...params, env: callerEnv })).toEqual({
        engineId: DEFAULT_MEMORY_DREAMING_PLUGIN_ID,
        selectedMemoryPluginId: "memory-lancedb",
      });
      expect(resolveAuthorizedDreamingSidecar(params)).toBeNull();
    } finally {
      envSnapshot.restore();
      clearBundledDiscoveryModeMemo();
      await fs.rm(compatRoot, { recursive: true, force: true });
      await fs.rm(plainRoot, { recursive: true, force: true });
    }
  });
});
