import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginInstallRecord } from "../../config/types.plugins.js";
import * as installSourceUtils from "../../infra/install-source-utils.js";
import { assessUpdateCandidateCompanions } from "./update-candidate-companions.js";
import { testing as updateCommandPluginsTesting } from "./update-command-plugins.test-support.js";

const TARGET = "2026.8.1-beta.2";
const configuredCodex = {
  agents: {
    defaults: {
      models: {
        "openai/gpt-5.6": { agentRuntime: { id: "codex" } },
      },
    },
  },
} as OpenClawConfig;

function assess(params?: {
  channel?: "stable" | "beta" | "extended-stable";
  installRecords?: Record<string, PluginInstallRecord>;
  config?: OpenClawConfig;
}) {
  return assessUpdateCandidateCompanions({
    config: params?.config ?? configuredCodex,
    installRecords: params?.installRecords ?? {},
    channel: params?.channel ?? "stable",
    targetVersion: TARGET,
    timeoutMs: 30_000,
    env: { HOME: "/managed", NPM_CONFIG_USERCONFIG: "/managed/.npmrc" },
  });
}

describe("assessUpdateCandidateCompanions", () => {
  const resolveNpmSpecMetadata = vi.spyOn(installSourceUtils, "resolveNpmSpecMetadata");

  afterEach(() => {
    vi.useRealTimers();
    resolveNpmSpecMetadata.mockReset();
  });

  it.each([
    { version: TARGET, status: "exact" },
    { version: "2026.8.1-beta.1", status: "mismatch" },
  ] as const)("reports $status for resolved version $version", async ({ version, status }) => {
    resolveNpmSpecMetadata.mockResolvedValue({
      ok: true,
      metadata: { name: "@openclaw/codex", version },
    });

    await expect(assess()).resolves.toEqual([
      expect.objectContaining({
        pluginId: "codex",
        requestedSpec: `@openclaw/codex@${TARGET}`,
        resolvedVersion: version,
        status,
      }),
    ]);
  });

  it.each([
    {
      packageOpenClaw: { compat: { pluginApi: ">=2026.9.1" } },
      reason: "requires plugin API >=2026.9.1",
    },
    {
      packageOpenClaw: { install: { minHostVersion: ">=2026.9.1" } },
      reason: "requires OpenClaw >=2026.9.1",
    },
  ])("rejects an exact cohort with incompatible package metadata", async (metadata) => {
    resolveNpmSpecMetadata.mockResolvedValue({
      ok: true,
      metadata: { name: "@openclaw/codex", version: TARGET, ...metadata },
    });

    await expect(assess()).resolves.toEqual([
      expect.objectContaining({
        status: "mismatch",
        reason: expect.stringContaining(metadata.reason),
      }),
    ]);
  });

  it.each([
    {
      result: { ok: false, error: "npm error ETARGET No matching version found" },
      status: "unavailable",
    },
    {
      result: { ok: false, error: "npm view failed: network timeout", category: "metadata-env" },
      status: "unknown",
    },
  ] as const)("maps a metadata failure to $status", async ({ result, status }) => {
    resolveNpmSpecMetadata.mockResolvedValue(result);
    await expect(assess()).resolves.toEqual([expect.objectContaining({ status })]);
  });

  it("classifies a beta fallback from a missing tag as a cohort mismatch", async () => {
    resolveNpmSpecMetadata
      .mockResolvedValueOnce({ ok: false, error: "npm error ETARGET" })
      .mockResolvedValueOnce({
        ok: true,
        metadata: { name: "@openclaw/codex", version: "2026.8.1-beta.1" },
      });

    const [result] = await assess({ channel: "beta" });

    expect(resolveNpmSpecMetadata).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ spec: "@openclaw/codex@beta" }),
    );
    expect(resolveNpmSpecMetadata).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ spec: "@openclaw/codex" }),
    );
    expect(result).toMatchObject({ status: "mismatch", resolvedVersion: "2026.8.1-beta.1" });
  });

  it("preserves an explicit extended-stable npm pin", async () => {
    resolveNpmSpecMetadata.mockResolvedValue({
      ok: true,
      metadata: { name: "@openclaw/codex", version: "2026.7.2" },
    });

    const [result] = await assess({
      channel: "extended-stable",
      installRecords: {
        codex: {
          source: "npm",
          spec: "@openclaw/codex@2026.7.2",
          resolvedName: "@openclaw/codex",
        },
      },
    });

    expect(result).toMatchObject({
      requestedSpec: "@openclaw/codex@2026.7.2",
      status: "mismatch",
    });
  });

  it("does not probe a preserved non-npm source or a blocked companion", async () => {
    await expect(
      assess({
        installRecords: { codex: { source: "git", spec: "github:example/codex" } },
      }),
    ).resolves.toEqual([
      expect.objectContaining({ status: "unknown", reason: "updater preserves git source" }),
    ]);
    await expect(
      assess({ config: { ...configuredCodex, plugins: { deny: ["codex"] } } }),
    ).resolves.toEqual([]);
    expect(resolveNpmSpecMetadata).not.toHaveBeenCalled();
  });

  it("aborts a hung metadata probe at the advisory deadline", async () => {
    vi.useFakeTimers();
    resolveNpmSpecMetadata.mockImplementation(
      ({ signal }) =>
        new Promise<never>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );

    const result = assess();
    await vi.advanceTimersByTimeAsync(15_000);

    await expect(result).resolves.toEqual([
      expect.objectContaining({ status: "unknown", reason: "metadata probe failed: aborted" }),
    ]);
  });

  it("shares one advisory deadline across a beta probe and fallback", async () => {
    vi.useFakeTimers();
    resolveNpmSpecMetadata
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ ok: false, error: "npm error ETARGET" }), 14_000);
          }),
      )
      .mockImplementationOnce(
        ({ signal }) =>
          new Promise<never>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
      );

    const result = assess({ channel: "beta" });
    await vi.advanceTimersByTimeAsync(15_000);

    await expect(result).resolves.toEqual([
      expect.objectContaining({ status: "unknown", reason: "metadata probe failed: aborted" }),
    ]);
    expect(resolveNpmSpecMetadata).toHaveBeenCalledTimes(2);
  });

  it("shares the configured release-bound runtime policy with post-update sync", () => {
    expect(
      updateCommandPluginsTesting.resolveVersionBoundToCorePluginIds({
        ...configuredCodex,
        acp: { enabled: true },
      }),
    ).toEqual(new Set(["codex"]));
  });
});
