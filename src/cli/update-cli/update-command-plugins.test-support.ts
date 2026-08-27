import {
  buildInvalidConfigPostCoreUpdateResult,
  collectMissingPluginInstallPayloads,
  resolvePostSyncPluginUpdateSkipIds,
  resolveVersionBoundToCorePluginIds,
} from "./update-command-plugins-internals.js";

export const testing = {
  buildInvalidConfigPostCoreUpdateResult,
  collectMissingPluginInstallPayloads,
  resolvePostSyncPluginUpdateSkipIds,
  resolveVersionBoundToCorePluginIds,
};
