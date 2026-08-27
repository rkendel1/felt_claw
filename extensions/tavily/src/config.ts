// Tavily helper module supports config behavior.
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolvePositiveTimeoutSeconds } from "openclaw/plugin-sdk/provider-web-search";
import { normalizeSecretInput } from "openclaw/plugin-sdk/secret-input";
import { resolveConfiguredSecretInputWithFallback } from "openclaw/plugin-sdk/secret-input-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

export const DEFAULT_TAVILY_BASE_URL = "https://api.tavily.com";
const DEFAULT_TAVILY_SEARCH_TIMEOUT_SECONDS = 30;
const DEFAULT_TAVILY_EXTRACT_TIMEOUT_SECONDS = 60;
const TAVILY_API_KEY_ENV_VAR = "TAVILY_API_KEY";
const TAVILY_API_KEY_CONFIG_PATH = "plugins.entries.tavily.config.webSearch.apiKey";

type TavilySearchConfig =
  | {
      apiKey?: unknown;
      baseUrl?: string;
    }
  | undefined;

type PluginEntryConfig = {
  webSearch?: {
    apiKey?: unknown;
    baseUrl?: string;
  };
};

/** Outcome of resolving the configured Tavily credential for a tool call. */
export type TavilyApiKeyResolution = {
  apiKey?: string;
  unresolvedRefReason?: string;
};

function resolveTavilySearchConfig(cfg?: OpenClawConfig): TavilySearchConfig {
  const pluginConfig = cfg?.plugins?.entries?.tavily?.config as PluginEntryConfig;
  const pluginWebSearch = pluginConfig?.webSearch;
  if (pluginWebSearch && typeof pluginWebSearch === "object" && !Array.isArray(pluginWebSearch)) {
    return pluginWebSearch;
  }
  return undefined;
}

/**
 * Resolve the Tavily credential the same way the web search provider path does, so
 * SecretRefs backed by any configured provider (env, file, exec, store) work for the
 * dedicated tools too. A configured SecretRef still never falls back to the ambient
 * environment variable: an unresolved ref reports why instead of borrowing a credential.
 */
export async function resolveTavilyApiKey(cfg?: OpenClawConfig): Promise<TavilyApiKeyResolution> {
  const search = resolveTavilySearchConfig(cfg);
  const resolved = await resolveConfiguredSecretInputWithFallback({
    config: cfg ?? ({} as OpenClawConfig),
    env: process.env,
    value: search?.apiKey,
    path: TAVILY_API_KEY_CONFIG_PATH,
    unresolvedReasonStyle: "detailed",
    readFallback: () => normalizeSecretInput(process.env[TAVILY_API_KEY_ENV_VAR]) || undefined,
  });
  return {
    ...(resolved.value ? { apiKey: resolved.value } : {}),
    ...(resolved.unresolvedRefReason ? { unresolvedRefReason: resolved.unresolvedRefReason } : {}),
  };
}

/** Build the operator-facing error for a tool call that has no usable credential. */
export function describeMissingTavilyApiKey(
  toolLabel: string,
  resolution: TavilyApiKeyResolution,
): string {
  if (resolution.unresolvedRefReason) {
    return `${toolLabel} could not resolve its Tavily API key. ${resolution.unresolvedRefReason}`;
  }
  return `${toolLabel} needs a Tavily API key. Set ${TAVILY_API_KEY_ENV_VAR} in the Gateway environment, or configure ${TAVILY_API_KEY_CONFIG_PATH}.`;
}

export function resolveTavilyBaseUrl(cfg?: OpenClawConfig): string {
  const search = resolveTavilySearchConfig(cfg);
  const configured =
    (normalizeOptionalString(search?.baseUrl) ?? "") ||
    normalizeSecretInput(process.env.TAVILY_BASE_URL) ||
    "";
  return configured || DEFAULT_TAVILY_BASE_URL;
}

export function resolveTavilySearchTimeoutSeconds(override?: number): number {
  return resolvePositiveTimeoutSeconds(override, DEFAULT_TAVILY_SEARCH_TIMEOUT_SECONDS);
}

export function resolveTavilyExtractTimeoutSeconds(override?: number): number {
  return resolvePositiveTimeoutSeconds(override, DEFAULT_TAVILY_EXTRACT_TIMEOUT_SECONDS);
}
