// Read-only availability check for configured companions tied to the core release cohort.
import {
  collectConfiguredRuntimePluginIds,
  resolveConfiguredRuntimePluginInstallCandidate,
} from "../../commands/doctor/shared/configured-runtime-plugin-installs.js";
import { collectBlockedPluginIds } from "../../commands/doctor/shared/missing-configured-plugin-install.ids.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginInstallRecord } from "../../config/types.plugins.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { resolveNpmSpecMetadata } from "../../infra/install-source-utils.js";
import { parseRegistryNpmSpec } from "../../infra/npm-registry-spec.js";
import type { UpdateChannel } from "../../infra/update-channels.js";
import { resolveNpmInstallSpecsForUpdateChannel } from "../../plugins/install-channel-specs.js";
import { validateOpenClawPackageInstallCompatibility } from "../../plugins/install-shared.js";
import { checkMinHostVersion } from "../../plugins/min-host-version.js";
import { resolveTrustedSourceLinkedOfficialNpmInstall } from "../../plugins/official-external-install-records.js";
import { resolveNpmUpdateSpecs } from "../../plugins/update-source.js";

export type UpdateCandidateCompanion = {
  pluginId: string;
  requestedSpec: string;
  status: "exact" | "mismatch" | "unavailable" | "unknown";
  resolvedVersion?: string;
  reason?: string;
};

const COMPANION_PROBE_TIMEOUT_MS = 15_000;

function isUnavailable(error: string): boolean {
  return /Package not found|E404|ETARGET|notarget|No matching version found|dist-tag|tag .*not found/i.test(
    error,
  );
}

function resolveInstallSpecs(params: {
  npmSpec: string;
  record?: PluginInstallRecord;
  channel: UpdateChannel;
  targetVersion: string;
}): { installSpec: string; fallbackSpec?: string } | undefined {
  const packageName = parseRegistryNpmSpec(params.npmSpec)?.name;
  if (!packageName) {
    return undefined;
  }
  if (params.record?.source === "npm") {
    const specs = resolveNpmUpdateSpecs({
      record: params.record,
      officialSpecOverride: params.npmSpec,
      updateChannel: params.channel,
      officialPackageName: packageName,
      coreVersion: params.targetVersion,
      versionBoundToCore: true,
    });
    return specs.installSpec
      ? { installSpec: specs.installSpec, fallbackSpec: specs.fallbackSpec }
      : undefined;
  }
  const specs = resolveNpmInstallSpecsForUpdateChannel({
    spec: params.npmSpec,
    updateChannel: params.channel,
    officialPackageName: packageName,
    coreVersion: params.targetVersion,
    versionBoundToCore: true,
  });
  return { installSpec: specs.installSpec, fallbackSpec: specs.fallbackSpec };
}

async function resolveMetadata(params: {
  spec: string;
  deadlineMs: number;
  env: NodeJS.ProcessEnv;
}) {
  const timeoutMs = Math.max(0, params.deadlineMs - Date.now());
  if (timeoutMs === 0) {
    throw new Error("advisory deadline exceeded");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await resolveNpmSpecMetadata({
      spec: params.spec,
      timeoutMs,
      signal: controller.signal,
      env: params.env,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function assessCompanion(params: {
  pluginId: string;
  npmSpec: string;
  record?: PluginInstallRecord;
  channel: UpdateChannel;
  targetVersion: string;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}): Promise<UpdateCandidateCompanion> {
  if (
    params.record &&
    !resolveTrustedSourceLinkedOfficialNpmInstall({
      pluginId: params.pluginId,
      record: params.record,
    })
  ) {
    return {
      pluginId: params.pluginId,
      requestedSpec: params.record.spec ?? params.record.source,
      status: "unknown",
      reason: `updater preserves ${params.record.source} source`,
    };
  }
  const specs = resolveInstallSpecs(params);
  if (!specs) {
    return {
      pluginId: params.pluginId,
      requestedSpec: params.npmSpec,
      status: "unknown",
      reason: "official npm spec is not registry-resolvable",
    };
  }
  const deadlineMs = Date.now() + params.timeoutMs;
  let result = await resolveMetadata({ ...params, spec: specs.installSpec, deadlineMs });
  let fallbackReason: string | undefined;
  if (!result.ok && specs.fallbackSpec) {
    fallbackReason = `${specs.installSpec} ${isUnavailable(result.error) ? "was unavailable" : "check failed"}; checked ${specs.fallbackSpec}`;
    result = await resolveMetadata({ ...params, spec: specs.fallbackSpec, deadlineMs });
  }
  if (!result.ok) {
    return {
      pluginId: params.pluginId,
      requestedSpec: specs.installSpec,
      status: isUnavailable(result.error) ? "unavailable" : "unknown",
      reason: result.error,
    };
  }
  const resolvedVersion = result.metadata.version;
  const compatibilityFailure = validateOpenClawPackageInstallCompatibility({
    runtime: {
      checkMinHostVersion,
      resolveCompatibilityHostVersion: () => params.targetVersion,
    },
    pluginId: params.pluginId,
    packageMetadata: result.metadata.packageOpenClaw,
  });
  return {
    pluginId: params.pluginId,
    requestedSpec: specs.installSpec,
    status:
      resolvedVersion === params.targetVersion && !compatibilityFailure ? "exact" : "mismatch",
    ...(resolvedVersion ? { resolvedVersion } : {}),
    ...(compatibilityFailure
      ? { reason: compatibilityFailure.error }
      : fallbackReason
        ? { reason: `${fallbackReason}; resolved ${resolvedVersion ?? "unknown"}` }
        : resolvedVersion !== params.targetVersion
          ? { reason: `resolved cohort differs from core ${params.targetVersion}` }
          : {}),
  };
}

export async function assessUpdateCandidateCompanions(params: {
  config: OpenClawConfig;
  installRecords: Record<string, PluginInstallRecord>;
  channel: UpdateChannel;
  targetVersion: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
}): Promise<UpdateCandidateCompanion[]> {
  if (params.config.plugins?.enabled === false) {
    return [];
  }
  const blocked = collectBlockedPluginIds(params.config);
  const candidates = collectConfiguredRuntimePluginIds(params.config).flatMap((pluginId) => {
    const candidate = resolveConfiguredRuntimePluginInstallCandidate(pluginId);
    const npmSpec = candidate?.npmSpec;
    return !blocked.has(pluginId) && candidate?.versionBoundToOpenClaw && npmSpec
      ? [{ pluginId: candidate.pluginId, npmSpec }]
      : [];
  });
  const timeoutMs = Math.min(params.timeoutMs, COMPANION_PROBE_TIMEOUT_MS);
  return await Promise.all(
    candidates.map(async (candidate) => {
      try {
        return await assessCompanion({
          pluginId: candidate.pluginId,
          npmSpec: candidate.npmSpec,
          record: params.installRecords[candidate.pluginId],
          channel: params.channel,
          targetVersion: params.targetVersion,
          timeoutMs,
          env: params.env ?? process.env,
        });
      } catch (error) {
        return {
          pluginId: candidate.pluginId,
          requestedSpec: candidate.npmSpec,
          status: "unknown",
          reason: `metadata probe failed: ${formatErrorMessage(error)}`,
        } satisfies UpdateCandidateCompanion;
      }
    }),
  );
}
