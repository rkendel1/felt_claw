// Generates short labels for sessions from conversation context.
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { createReasoningTagTextPartitioner } from "../../../packages/markdown-core/src/reasoning-tags.js";
import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { runIsolatedCompletion } from "../../agents/isolated-completion.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { resolveSimpleCompletionSelectionForAgent } from "../../agents/simple-completion-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

const DEFAULT_MAX_LABEL_LENGTH = 128;
// Reasoning models spend output tokens before emitting the short visible label.
const CONVERSATION_LABEL_MAX_TOKENS = 4_096;
const TIMEOUT_MS = 15_000;

type LabelModelPhase = "utility" | "primary fallback";
type ConversationLabelAttempt = {
  modelRef?: string;
  useUtilityModel?: boolean;
  preferredProfile?: string;
};

/** Inputs for generating a short conversation label from the configured utility model. */
export type ConversationLabelParams = {
  userMessage: string;
  prompt: string;
  cfg: OpenClawConfig;
  agentId?: string;
  agentDir?: string;
  agentHarnessRuntimeOverride?: string;
  modelRef?: string;
  timeoutMs?: number;
  maxLength?: number;
};
type ResolvedLabelParams = ConversationLabelParams & { agentId: string };

type ConversationLabelFallbackParams = ConversationLabelParams & {
  utilityModelRef?: string;
  regularModelRef: string;
  preferredProfile?: string;
  normalizeLabel?: (label: string) => string | null;
};

function resolvePositiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function collectStrictlyVisibleText(text: string): string {
  const partitioner = createReasoningTagTextPartitioner();
  partitioner.markStrict();
  return [...partitioner.push(text), ...partitioner.flush()]
    .filter((delta) => delta.kind === "text")
    .map((delta) => delta.text)
    .join("")
    .trim();
}

function resolveAttemptSelection(params: ResolvedLabelParams, attempt: ConversationLabelAttempt) {
  return resolveSimpleCompletionSelectionForAgent({
    cfg: params.cfg,
    agentId: params.agentId,
    agentDir: params.agentDir,
    ...(attempt.modelRef ? { modelRef: attempt.modelRef } : {}),
    ...(attempt.useUtilityModel !== undefined ? { useUtilityModel: attempt.useUtilityModel } : {}),
  });
}

function resolveRawModelProvider(modelRef: string | undefined): string | undefined {
  const model = splitTrailingAuthProfile(modelRef?.trim() ?? "").model;
  const separator = model.indexOf("/");
  const provider = separator > 0 ? model.slice(0, separator).trim().toLowerCase() : "";
  return provider || undefined;
}

async function runLabelAttempts(
  params: ResolvedLabelParams & {
    attempts: readonly ConversationLabelAttempt[];
    normalizeLabel?: (label: string) => string | null;
  },
): Promise<string | null> {
  const seen = new Set<string>();
  const failures: LabelModelPhase[] = [];
  for (const [index, attempt] of params.attempts.entries()) {
    const selection = resolveAttemptSelection(params, attempt);
    const rawRef = splitTrailingAuthProfile(attempt.modelRef?.trim() ?? "");
    const key = selection
      ? [
          "resolved",
          selection.provider,
          selection.runtimeProvider ?? "",
          selection.modelId,
          selection.profileId ?? attempt.preferredProfile ?? "",
        ].join("\0")
      : ["raw", rawRef.model, rawRef.profile ?? attempt.preferredProfile ?? ""].join("\0");
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    try {
      if (!selection) {
        throw new Error("conversation label model selection unavailable");
      }
      const completion = await runIsolatedCompletion({
        config: params.cfg,
        provider: selection.runtimeProvider ?? selection.provider,
        model: selection.modelId,
        authProfileId: selection.profileId ?? attempt.preferredProfile,
        agentId: params.agentId,
        agentDir: params.agentDir ?? selection.agentDir,
        ...(params.agentHarnessRuntimeOverride
          ? { agentHarnessRuntimeOverride: params.agentHarnessRuntimeOverride }
          : {}),
        systemPrompt: params.prompt,
        prompt: params.userMessage,
        timeoutMs: resolvePositiveInteger(params.timeoutMs, TIMEOUT_MS),
        streamParams: {
          maxTokens: CONVERSATION_LABEL_MAX_TOKENS,
          reasoningTagMode: "strict",
        },
      });
      const label =
        truncateUtf16Safe(
          collectStrictlyVisibleText(completion.text),
          resolvePositiveInteger(params.maxLength, DEFAULT_MAX_LABEL_LENGTH),
        ) || null;
      const normalized = label && params.normalizeLabel ? params.normalizeLabel(label) : label;
      if (normalized) {
        return normalized;
      }
    } catch {
      failures.push(index === params.attempts.length - 1 ? "primary fallback" : "utility");
    }
  }
  if (failures.length > 0) {
    // Keep provider errors and credentials out of logs while still recording the
    // owned operation that failed after every configured route was exhausted.
    throw new Error(`conversation label generation failed (${failures.join(", ")})`);
  }
  return null;
}

/** Generates a bounded human-readable label for a session, or null for empty output. */
export async function generateConversationLabel(
  params: ConversationLabelParams,
): Promise<string | null> {
  const agentId = params.agentId ?? resolveDefaultAgentId(params.cfg);
  const attempts: ConversationLabelAttempt[] = params.modelRef
    ? [{ modelRef: params.modelRef }]
    : [{ useUtilityModel: true }, { useUtilityModel: false }];
  return await runLabelAttempts({
    ...params,
    agentId,
    attempts,
  });
}

/** Tries an explicit utility model once, then the regular model once when needed. */
export async function generateConversationLabelWithFallback(
  params: ConversationLabelFallbackParams,
): Promise<string | null> {
  const agentId = params.agentId ?? resolveDefaultAgentId(params.cfg);
  const regularAttempt: ConversationLabelAttempt = {
    modelRef: params.regularModelRef,
    ...(params.preferredProfile ? { preferredProfile: params.preferredProfile } : {}),
  };
  const utilityRef = params.utilityModelRef?.trim();
  let utilityAttempt: ConversationLabelAttempt | undefined;
  if (utilityRef) {
    const candidate: ConversationLabelAttempt = { modelRef: utilityRef };
    const resolvedParams = { ...params, agentId };
    const utilitySelection = resolveAttemptSelection(resolvedParams, candidate);
    const regularSelection = resolveAttemptSelection(resolvedParams, regularAttempt);
    const utilityAuthProvider = utilitySelection?.provider ?? resolveRawModelProvider(utilityRef);
    const regularAuthProvider =
      regularSelection?.provider ?? resolveRawModelProvider(params.regularModelRef);
    const utilityRawProfile = splitTrailingAuthProfile(utilityRef).profile;
    const inheritsRegularProfile =
      params.preferredProfile &&
      !utilitySelection?.profileId &&
      !utilityRawProfile &&
      utilityAuthProvider &&
      utilityAuthProvider === regularAuthProvider;
    utilityAttempt = inheritsRegularProfile
      ? { modelRef: `${utilityRef}@${params.preferredProfile}` }
      : candidate;
  }
  return await runLabelAttempts({
    ...params,
    agentId,
    attempts: [...(utilityAttempt ? [utilityAttempt] : []), regularAttempt],
  });
}
