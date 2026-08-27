import type { ConfigFileSnapshot } from "../../config/types.openclaw.js";
import type { PluginInstallRecord } from "../../config/types.plugins.js";
import type { UpdateChannel } from "../../infra/update-channels.js";
import { loadInstalledPluginIndexInstallRecords } from "../../plugins/installed-plugin-index-records.js";
import {
  assessUpdateCandidateCompanions,
  type UpdateCandidateCompanion,
} from "./update-candidate-companions.js";
import { inspectOwnedManagedUpdateContext } from "./update-command-managed-context.js";

type UpdateCommandCompanionAssessment = {
  companions?: UpdateCandidateCompanion[];
  warning?: string;
  installRecords?: Record<string, PluginInstallRecord>;
};

export async function assessUpdateCommandCompanions(params: {
  root: string;
  processEnv: NodeJS.ProcessEnv;
  invocationCwd?: string;
  allowBlockedServiceRead: boolean;
  configSnapshot: ConfigFileSnapshot;
  channel: UpdateChannel;
  targetVersion: string;
  timeoutMs: number;
}): Promise<UpdateCommandCompanionAssessment> {
  const inspection = await inspectOwnedManagedUpdateContext({
    root: params.root,
    processEnv: params.processEnv,
    invocationCwd: params.invocationCwd,
    allowBlockedServiceRead: params.allowBlockedServiceRead,
  });
  if (inspection.status === "unavailable") {
    return { warning: "managed Gateway profile could not be read" };
  }
  const managedContext = inspection.status === "ready" ? inspection.context : undefined;
  const configSnapshot = managedContext?.configSnapshot ?? params.configSnapshot;
  if (!configSnapshot.valid) {
    return { warning: "configuration is invalid" };
  }
  const installRecords =
    managedContext?.pluginInstallRecords ??
    (await loadInstalledPluginIndexInstallRecords().catch(() => undefined));
  if (!installRecords) {
    return { warning: "plugin installation records could not be read" };
  }
  return {
    companions: await assessUpdateCandidateCompanions({
      config: configSnapshot.sourceConfig,
      installRecords,
      channel: params.channel,
      targetVersion: params.targetVersion,
      timeoutMs: params.timeoutMs,
      env: managedContext?.env ?? params.processEnv,
    }),
    installRecords,
  };
}
