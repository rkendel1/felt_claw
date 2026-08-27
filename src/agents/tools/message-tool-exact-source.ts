import { normalizeOptionalStringifiedId } from "@openclaw/normalization-core/string-coerce";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import type { PreparedMessageToolCatalog } from "../../channels/plugins/message-action-discovery.js";
import type { ChannelMessageActionName } from "../../channels/plugins/types.public.js";
import { resolveActionDeliveryTargetAlias } from "../../infra/outbound/message-action-spec.js";
import { normalizeAccountId } from "../../routing/session-key.js";
import { INTERNAL_MESSAGE_CHANNEL, normalizeMessageChannel } from "../../utils/message-channel.js";

export function resolveTrustedDecisionChannel(
  raw: string | null | undefined,
  catalog: PreparedMessageToolCatalog | undefined,
): string | undefined {
  const channel = normalizeMessageChannel(raw);
  if (!channel) {
    return undefined;
  }
  return channel === INTERNAL_MESSAGE_CHANNEL || catalog?.getChannel(channel) ? channel : undefined;
}

export function resolvesToDeferredExactSource(params: {
  action: ChannelMessageActionName;
  args: Record<string, unknown>;
  channel?: string | null;
  accountId?: string;
  sourceAccountId?: string;
  currentChannelProvider?: string;
  currentChannelId?: string;
  currentMessagingTarget?: string;
  currentThreadTs?: string;
}): boolean {
  if (params.action !== "send" && params.action !== "reply") {
    return false;
  }
  if (params.args.dryRun === true) {
    return false;
  }
  const sourceChannel = normalizeMessageChannel(params.currentChannelProvider);
  const channel = normalizeMessageChannel(params.channel);
  if (!sourceChannel || channel !== sourceChannel) {
    return false;
  }

  const requestedAccountId = normalizeAccountId(params.accountId ?? "default");
  const sourceAccountId = normalizeAccountId(params.sourceAccountId ?? "default");
  if (requestedAccountId !== sourceAccountId) {
    return false;
  }

  let deliveryAliasTarget: string | undefined;
  try {
    deliveryAliasTarget = resolveActionDeliveryTargetAlias(params.action, params.args, {
      channel,
      aliasSpec: getChannelPlugin(channel)?.actions?.messageActionTargetAliases?.[params.action],
    });
  } catch {
    return false;
  }
  const targets = ["target", "to", "channelId"]
    .map((key) => normalizeOptionalStringifiedId(params.args[key]))
    .concat(deliveryAliasTarget ?? [])
    .filter((value): value is string => Boolean(value));
  if (new Set(targets).size > 1) {
    return false;
  }
  const target = targets[0];
  if (target) {
    const toolContext = {
      currentChannelId: params.currentChannelId,
      currentMessagingTarget: params.currentMessagingTarget,
      currentChannelProvider: sourceChannel,
      currentThreadTs: params.currentThreadTs,
    };
    const matchesCurrentTarget =
      getChannelPlugin(channel)?.threading?.matchesToolContextTarget?.({
        target,
        toolContext,
      }) === true ||
      target === params.currentChannelId ||
      target === params.currentMessagingTarget;
    if (!matchesCurrentTarget) {
      return false;
    }
  }

  const sourceThreadId = normalizeOptionalStringifiedId(params.currentThreadTs);
  const explicitThreadId = normalizeOptionalStringifiedId(params.args.threadId);
  const suppressesImplicitThread = params.args.topLevel === true || params.args.threadId === null;
  const effectiveThreadId =
    explicitThreadId ?? (suppressesImplicitThread ? undefined : sourceThreadId);
  return effectiveThreadId === sourceThreadId;
}
