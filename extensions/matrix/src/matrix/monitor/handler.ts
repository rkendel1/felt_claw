import { resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import {
  createChannelInboundEnvelopeBuilder,
  hasFinalInboundReplyDispatch,
  type InboundEventKind,
  resolveInboundReplyDispatchCounts,
} from "openclaw/plugin-sdk/channel-inbound";
import { resolveChannelContextVisibilityMode } from "openclaw/plugin-sdk/context-visibility-runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { bindMatrixSourceFinalizationReplyOptions } from "openclaw/plugin-sdk/matrix-source-finalization-runtime";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { resolveInboundLastRouteSessionKey } from "openclaw/plugin-sdk/routing";
import { resolvePinnedMainDmOwnerFromAllowlist } from "openclaw/plugin-sdk/security-runtime";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { isPollEventType } from "../poll-types.js";
import {
  hasMatrixOpenClawPreviewMarker,
  parseMatrixOpenClawPreviewEvent,
  type MatrixOpenClawPreviewMarker,
} from "../preview-protocol.js";
import type { LocationMessageEventContent } from "../sdk.js";
import { normalizeMatrixUserId } from "./allowlist.js";
import { resolveMatrixMonitorLiveUserAllowlist } from "./config.js";
import { resolveMatrixInboundContext } from "./handler-context.js";
import { createMatrixDraftController } from "./handler-draft-controller.js";
import {
  markTrackedRoomIfFirst,
  shouldDeferMatrixAudioPreflightForRoomIngress,
} from "./handler-helpers.js";
import { resolveMatrixIngressAccess } from "./handler-ingress-access.js";
import { resolveMatrixIngressContent } from "./handler-ingress-content.js";
import { readMatrixIngressPrefix } from "./handler-ingress-prefix.js";
import { createMatrixReplyDispatcher } from "./handler-reply-dispatcher.js";
import { loadMatrixSendModule, redactMatrixDraftEvent } from "./handler-runtime.js";
import { createMatrixHandlerState } from "./handler-state.js";
import type { MatrixHandlerRuntimeConfig, MatrixMonitorHandlerParams } from "./handler-types.js";
import type { MatrixLocationPayload } from "./location.js";
import { createMatrixReplyContextResolver } from "./reply-context.js";
import { createRoomHistoryTracker, type ReservedHistorySlot } from "./room-history.js";
import { resolveMatrixRoomConfig } from "./rooms.js";
import {
  createReplyPrefixOptions,
  createTypingCallbacks,
  getAgentScopedMediaLocalRoots,
  logTypingFailure,
} from "./runtime-api.js";
import { createMatrixThreadContextResolver } from "./thread-context.js";
import {
  MATRIX_ACTIVE_PREVIEW_TTL_MS,
  MATRIX_TERMINAL_REPLAY_TTL_MS,
} from "./turn-taking-coordinator.js";
import type { MatrixRawEvent, RoomMessageEventContent } from "./types.js";
import { EventType } from "./types.js";

export function createMatrixRoomMessageHandler(params: MatrixMonitorHandlerParams) {
  const {
    client,
    core,
    cfg,
    accountId,
    runtime,
    logger,
    logVerboseMessage,
    allowFromResolvedEntries = [],
    groupAllowFromResolvedEntries = [],
    configuredBotUserIds = new Set<string>(),
    groupPolicy,
    replyToMode,
    dmSessionScope,
    streaming,
    previewToolProgressEnabled,
    blockStreamingEnabled,
    textLimit,
    historyLimit,
    startupMs,
    startupGraceMs,
    dropPreStartupMessages,
    inboundDeduper,
    directTracker,
    getRoomInfo,
    getMemberDisplayName,
    needsRoomAliasesForTurnTakingConfig,
    resolveLiveUserAllowlist = resolveMatrixMonitorLiveUserAllowlist,
    resolveStorePath: resolveStorePathImpl = resolveStorePath,
    createChannelInboundEnvelopeBuilder:
      createChannelInboundEnvelopeBuilderImpl = createChannelInboundEnvelopeBuilder,
    finalizeInboundContext,
    resolveHumanDelayConfig: resolveHumanDelayConfigImpl = resolveHumanDelayConfig,
  } = params;
  const handlerConfig: MatrixHandlerRuntimeConfig = {
    ...params,
    allowFromResolvedEntries,
    groupAllowFromResolvedEntries,
    configuredBotUserIds,
    resolveLiveUserAllowlist,
    resolveStorePath: resolveStorePathImpl,
    createChannelInboundEnvelopeBuilder: createChannelInboundEnvelopeBuilderImpl,
    resolveHumanDelayConfig: resolveHumanDelayConfigImpl,
  };
  const contextVisibilityMode = resolveChannelContextVisibilityMode({
    cfg,
    channel: "matrix",
    accountId,
  });
  const handlerState = createMatrixHandlerState({
    core,
    accountId,
    runtime,
    allowFromResolvedEntries,
    groupAllowFromResolvedEntries,
    resolveLiveUserAllowlist,
  });
  const resolveThreadContext = createMatrixThreadContextResolver({
    client,
    getMemberDisplayName,
    logVerboseMessage,
  });
  const resolveReplyContext = createMatrixReplyContextResolver({
    client,
    getMemberDisplayName,
    logVerboseMessage,
  });
  const roomHistoryTracker = createRoomHistoryTracker();
  const roomIngressQueue = new KeyedAsyncQueue();
  const turnTakingProtocolPreflightQueue = new KeyedAsyncQueue();
  const sharedDmContextNoticeRooms = new Set<string>();
  const turnTakingWireEventTypeCache =
    params.turnTakingWireEventTypeCache ?? new Map<string, "m.room.message" | "m.room.encrypted">();

  const runRoomIngress = async <T>(roomId: string, task: () => Promise<T>): Promise<T> => {
    return await roomIngressQueue.enqueue(roomId, task);
  };

  // Matrix event callbacks run concurrently. Hold only protocol preflight in
  // callback order so a redaction cannot stall on room metadata while a later
  // preview overtakes it. Full message/agent work remains concurrent.
  const acquireTurnTakingProtocolPreflight = async (
    roomId: string,
  ): Promise<() => Promise<void>> => {
    let markAcquired!: () => void;
    let releaseHold!: () => void;
    const acquired = new Promise<void>((resolve) => {
      markAcquired = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const queued = turnTakingProtocolPreflightQueue.enqueue(roomId, async () => {
      markAcquired();
      await hold;
    });
    await acquired;
    let released = false;
    return async () => {
      if (released) {
        return;
      }
      released = true;
      releaseHold();
      await queued;
    };
  };

  const isTurnTakingDisabledForRoom = async (roomId: string): Promise<boolean> => {
    const roomInfo = needsRoomAliasesForTurnTakingConfig
      ? await getRoomInfo(roomId, { includeAliases: true })
      : undefined;
    const aliases = roomInfo
      ? [roomInfo.canonicalAlias ?? "", ...roomInfo.altAliases].filter(Boolean)
      : [];
    return (
      resolveMatrixRoomConfig({
        rooms: params.turnTakingRoomsConfig,
        roomId,
        aliases,
      }).config?.turnTaking === false
    );
  };

  return async (roomId: string, incomingEvent: MatrixRawEvent) => {
    let event = incomingEvent;
    let inboundEventKind: InboundEventKind = "user_request";
    let inboundReplayClaim:
      | import("openclaw/plugin-sdk/persistent-dedupe").ChannelReplayClaimHandle
      | undefined;
    let draftControllerRef: Awaited<ReturnType<typeof createMatrixDraftController>> | undefined;
    let settleForegroundDraftPresentation: (() => Promise<void>) | undefined;
    let enhancedTurnTakingActive = false;
    let releaseTurnTakingIngress: (() => void) | undefined;
    let releaseTurnTakingProtocolPreflight: (() => Promise<void>) | undefined;
    let previewObservationId: string | undefined;
    let previewObservationOnly = false;
    try {
      if (event.type === EventType.RoomMessageEncrypted) {
        turnTakingWireEventTypeCache.set(roomId, EventType.RoomMessageEncrypted);
        // Encrypted payloads are emitted separately after decryption.
        return;
      }
      if (event.type === EventType.RoomEncryption) {
        turnTakingWireEventTypeCache.set(roomId, EventType.RoomMessageEncrypted);
        return;
      }
      if (event.unsigned?.redacted_because) {
        return;
      }
      const turnTakingConfig = params.turnTaking;
      const turnTakingRequested = turnTakingConfig?.enabled === true;
      const hasReservedPreviewMarker = hasMatrixOpenClawPreviewMarker(event);
      const registerTurnTakingIngress = (candidate: MatrixRawEvent) => {
        if (
          releaseTurnTakingIngress ||
          !turnTakingRequested ||
          !params.turnTakingCoordinator ||
          candidate.type !== EventType.RoomMessage
        ) {
          return;
        }
        const eventId = candidate.event_id?.trim();
        const senderId = candidate.sender?.trim();
        if (!eventId || !senderId) {
          return;
        }
        releaseTurnTakingIngress = params.turnTakingCoordinator.beginIngressObservation?.({
          roomId,
          eventId,
          senderId,
          accountId,
        });
      };
      // Ordinary room messages can enter the shared metadata barrier as soon as
      // their event type is known. Reserved preview frames register only after
      // interception promotes a trusted final, so edits and protocol noise can
      // never delay an unrelated final reply.
      if (!hasReservedPreviewMarker) {
        registerTurnTakingIngress(event);
      }
      // The wire marker is reserved even when this installation has the feature
      // disabled. Never let another gateway's protocol frame become ordinary
      // bot text, history, a command, or a new agent turn.
      if (hasReservedPreviewMarker && (!turnTakingRequested || !params.turnTakingCoordinator)) {
        logVerboseMessage(
          `matrix: consume enhanced preview protocol while turn-taking is inactive room=${roomId}`,
        );
        return;
      }
      if (
        turnTakingRequested &&
        params.turnTakingCoordinator &&
        (hasReservedPreviewMarker || event.type === EventType.RoomRedaction)
      ) {
        releaseTurnTakingProtocolPreflight = await acquireTurnTakingProtocolPreflight(roomId);
      }
      if (
        event.type === EventType.RoomRedaction &&
        turnTakingRequested &&
        params.turnTakingCoordinator
      ) {
        const contentRedacts =
          typeof event.content.redacts === "string" ? event.content.redacts.trim() : "";
        const targetEventId = event.redacts?.trim() || contentRedacts;
        if (targetEventId) {
          // Record exact-id tombstones before fallible room alias/encryption
          // lookups. A transient preflight failure must not let a later preview
          // resurrect an event that Matrix already redacted.
          await params.turnTakingCoordinator.observePreviewRedaction({ roomId, targetEventId });
        }
        return;
      }
      const turnTakingDisabledForRoom = turnTakingRequested
        ? await isTurnTakingDisabledForRoom(roomId)
        : false;
      if (hasReservedPreviewMarker && turnTakingDisabledForRoom) {
        logVerboseMessage(`matrix: consume enhanced preview protocol in opted-out room=${roomId}`);
        return;
      }
      let turnTakingTransportSupported = false;
      if (turnTakingRequested && !turnTakingDisabledForRoom) {
        let wireEventType = turnTakingWireEventTypeCache.get(roomId);
        if (!wireEventType) {
          wireEventType = await client.getMessageWireEventType(roomId).catch((error) => {
            logVerboseMessage(
              `matrix: unable to prove unencrypted room for enhanced turn-taking room=${roomId}: ${String(error)}`,
            );
            return undefined;
          });
          if (wireEventType) {
            turnTakingWireEventTypeCache.set(roomId, wireEventType);
          }
        }
        turnTakingTransportSupported = wireEventType === EventType.RoomMessage;
      }
      const turnTakingEnabled =
        turnTakingRequested && !turnTakingDisabledForRoom && turnTakingTransportSupported;
      if (hasReservedPreviewMarker && !turnTakingEnabled) {
        logVerboseMessage(
          `matrix: consume enhanced preview protocol in unsupported encrypted room=${roomId}`,
        );
        return;
      }
      if (turnTakingEnabled && params.turnTakingCoordinator && hasReservedPreviewMarker) {
        const senderId = event.sender?.trim();
        if (!senderId || senderId === (await client.getUserId())) {
          return;
        }
        const parsedPreview = parseMatrixOpenClawPreviewEvent(event);
        const eventTs =
          parsedPreview.kind === "preview"
            ? parsedPreview.envelope.sourceEvent.origin_server_ts
            : event.origin_server_ts;
        const eventAge =
          parsedPreview.kind === "preview"
            ? (parsedPreview.envelope.sourceEvent.unsigned?.age ?? event.unsigned?.age)
            : event.unsigned?.age;
        const staleInProgressPreview =
          parsedPreview.kind === "preview" &&
          parsedPreview.envelope.marker.state === "in-progress" &&
          ((typeof eventTs === "number" && Date.now() - eventTs > MATRIX_ACTIVE_PREVIEW_TTL_MS) ||
            (typeof eventTs !== "number" &&
              typeof eventAge === "number" &&
              eventAge > MATRIX_ACTIVE_PREVIEW_TTL_MS));
        if (staleInProgressPreview) {
          logVerboseMessage(
            `matrix: drop stale in-progress sibling preview room=${roomId} id=${event.event_id ?? "unknown"}`,
          );
          return;
        }
        const staleTerminalPreview =
          parsedPreview.kind === "preview" &&
          (parsedPreview.envelope.marker.state === "final" ||
            parsedPreview.envelope.marker.state === "abandoned") &&
          ((typeof eventTs === "number" && Date.now() - eventTs > MATRIX_TERMINAL_REPLAY_TTL_MS) ||
            (typeof eventTs !== "number" &&
              typeof eventAge === "number" &&
              eventAge > MATRIX_TERMINAL_REPLAY_TTL_MS));
        if (staleTerminalPreview) {
          logVerboseMessage(
            `matrix: drop stale sibling preview terminal room=${roomId} id=${event.event_id ?? "unknown"}`,
          );
          return;
        }
        if (
          dropPreStartupMessages &&
          ((typeof eventTs === "number" && eventTs < startupMs - startupGraceMs) ||
            (typeof eventTs !== "number" &&
              typeof eventAge === "number" &&
              eventAge > startupGraceMs))
        ) {
          return;
        }
        const previewIngress = await params.turnTakingCoordinator.interceptPreviewEvent({
          cfg,
          roomId,
          accountId,
          event,
        });
        if (previewIngress.kind === "consume") {
          logVerboseMessage(
            `matrix: ${previewIngress.reason} room=${roomId} id=${event.event_id ?? "unknown"}`,
          );
          return;
        }
        if (previewIngress.kind === "authorize") {
          event = previewIngress.event;
          previewObservationId = previewIngress.observationId;
          previewObservationOnly = true;
        } else if (previewIngress.kind === "promote") {
          event = previewIngress.event;
          previewObservationId = previewIngress.observationId;
          // This branch is local proof that the coordinator authenticated and
          // promoted the sibling final. Do not derive ambient authority from a
          // field on an event supplied directly to the handler.
          inboundEventKind = "room_event";
          registerTurnTakingIngress(event);
        } else {
          logVerboseMessage(
            `matrix: consume unpromoted enhanced preview protocol room=${roomId} id=${event.event_id ?? "unknown"}`,
          );
          return;
        }
      }
      await releaseTurnTakingProtocolPreflight?.();
      releaseTurnTakingProtocolPreflight = undefined;
      const eventId = typeof event.event_id === "string" ? event.event_id.trim() : "";
      const eventType = event.type;

      const isPollEvent = isPollEventType(eventType);
      const isReactionEvent = eventType === EventType.Reaction;
      const locationContent = event.content as LocationMessageEventContent;
      const isLocationEvent =
        eventType === EventType.Location ||
        (eventType === EventType.RoomMessage && locationContent.msgtype === EventType.Location);
      if (
        eventType !== EventType.RoomMessage &&
        !isPollEvent &&
        !isLocationEvent &&
        !isReactionEvent
      ) {
        return;
      }
      logVerboseMessage(
        `matrix: inbound event room=${roomId} type=${eventType} id=${event.event_id ?? "unknown"}`,
      );
      const senderId = event.sender;
      if (!senderId) {
        return;
      }
      const eventTs = event.origin_server_ts;
      const eventAge = event.unsigned?.age;
      const commitInboundEventIfClaimed = async () => {
        const claim = inboundReplayClaim;
        if (!claim) {
          return;
        }
        await claim.commit();
        if (inboundReplayClaim === claim) {
          inboundReplayClaim = undefined;
        }
      };
      const readIngressPrefix = () =>
        readMatrixIngressPrefix({
          client,
          senderId,
          dropPreStartupMessages,
          eventTs: eventTs ?? undefined,
          eventAge: eventAge ?? undefined,
          startupMs,
          startupGraceMs,
          event,
          eventType,
          eventId,
          inboundDeduper,
          roomId,
          logVerboseMessage,
          directTracker,
          claimInboundReplay: (handle) => {
            inboundReplayClaim = handle;
          },
          skipInboundReplayClaim: previewObservationOnly,
        });
      const continueIngress = async (paramsLocal: {
        audioPreflightMode?: "defer" | "run";
        content: RoomMessageEventContent;
        isDirectMessage: boolean;
        locationPayload: MatrixLocationPayload | null;
        reservedHistorySlot?: ReservedHistorySlot;
        selfUserId: string;
      }) => {
        const access = await resolveMatrixIngressAccess({
          handler: handlerConfig,
          params: paramsLocal,
          roomId,
          event,
          eventTs: eventTs ?? undefined,
          senderId,
          isReactionEvent,
          readStoreAllowFrom: handlerState.readStoreAllowFrom,
          shouldSendPairingReply: handlerState.shouldSendPairingReply,
          resolveLiveAccountAllowlists: handlerState.resolveLiveAccountAllowlists,
          roomHistoryTracker,
          commitInboundEventIfClaimed,
        });
        if (!access) {
          return undefined;
        }
        if (previewObservationId && params.turnTakingCoordinator) {
          const authorized = await params.turnTakingCoordinator.authorizePreviewObservation({
            roomId,
            accountId,
            observationId: previewObservationId,
          });
          if (!authorized) {
            logVerboseMessage(
              `matrix: enhanced preview observation was no longer current room=${roomId} id=${previewObservationId}`,
            );
            await access.commitInboundEventIfClaimedAndDiscardReserved();
            return undefined;
          }
          if (previewObservationOnly) {
            await access.commitInboundEventIfClaimedAndDiscardReserved();
            return undefined;
          }
        }
        return await resolveMatrixIngressContent({
          handler: handlerConfig,
          params: paramsLocal,
          access,
          roomId,
          event,
          eventType,
          isPollEvent,
          eventTs: eventTs ?? undefined,
          senderId,
          roomHistoryTracker,
          commitInboundEventIfClaimed,
          turnTakingTransportSupported,
        });
      };
      const ingressResult =
        historyLimit > 0
          ? await runRoomIngress(roomId, async () => {
              const prefix = await readIngressPrefix();
              if (!prefix) {
                return undefined;
              }
              if (prefix.isDirectMessage) {
                return { deferredPrefix: prefix } as const;
              }
              const result = await continueIngress({
                ...prefix,
                audioPreflightMode: shouldDeferMatrixAudioPreflightForRoomIngress({
                  content: prefix.content,
                  cfg,
                })
                  ? "defer"
                  : "run",
              });
              return result && "deferredPrefix" in result
                ? { deferredPrefix: result.deferredPrefix }
                : { ingressResult: result };
            })
          : undefined;
      const resolvedIngressResult =
        historyLimit > 0
          ? ingressResult?.deferredPrefix
            ? await continueIngress(ingressResult.deferredPrefix)
            : ingressResult?.ingressResult
          : await (async () => {
              const prefix = await readIngressPrefix();
              if (!prefix) {
                return undefined;
              }
              return await continueIngress(prefix);
            })();
      if (!resolvedIngressResult) {
        return;
      }
      if ("deferredPrefix" in resolvedIngressResult) {
        return;
      }

      const {
        route: _route,
        hasExplicitSessionBinding,
        roomConfig,
        isDirectMessage,
        isRoom,
        shouldRequireMention,
        wasMentioned,
        effectiveWasMentioned,
        shouldBypassMention,
        canDetectMention,
        commandAuthorized,
        inboundHistory,
        senderName,
        bodyText,
        commandBodyText,
        media,
        preflightAudioTranscript,
        locationPayload,
        messageId,
        triggerSnapshot,
        threadRootId,
        thread,
        botLoopProtection,
        enhancedTurnTakingEligible,
        turnTakingBaselineSequence,
        turnTakingInitialActivePreviewResponseIds,
        effectiveGroupAllowFrom,
        effectiveRoomUsers,
        resolveMessageIngress,
        selfUserId,
      } = resolvedIngressResult;
      enhancedTurnTakingActive = enhancedTurnTakingEligible;
      const enhancedFreshnessGateEnabled =
        enhancedTurnTakingEligible &&
        turnTakingBaselineSequence !== undefined &&
        (params.turnTaking?.redraftDepth ?? 1) > 0;

      // Keep the per-room ingress gate focused on ordering-sensitive state updates.
      // Prompt/session enrichment below can run concurrently after the history snapshot is fixed.
      const inboundContext = await resolveMatrixInboundContext({
        resolveMessageIngress,
        client,
        core,
        cfg,
        accountId,
        runtime,
        logVerboseMessage,
        roomId,
        event,
        eventTs: eventTs ?? undefined,
        route: _route,
        isDirectMessage,
        isRoom,
        effectiveRoomUsers,
        groupPolicy,
        effectiveGroupAllowFrom,
        contextVisibilityMode,
        resolveThreadContext,
        resolveReplyContext,
        threadRootId,
        thread,
        getRoomInfo,
        senderId,
        senderName,
        bodyText,
        commandBodyText,
        roomConfig,
        messageId,
        inboundHistory,
        wasMentioned,
        effectiveWasMentioned,
        shouldBypassMention,
        canDetectMention,
        shouldRequireMention,
        commandAuthorized,
        inboundEventKind,
        locationPayload,
        media,
        preflightAudioTranscript,
        historyLimit,
        hasExplicitSessionBinding,
        dmSessionScope,
        sharedDmContextNoticeRooms,
        resolveStorePath: resolveStorePathImpl,
        createChannelInboundEnvelopeBuilder: createChannelInboundEnvelopeBuilderImpl,
        finalizeInboundContext,
      });
      if (!inboundContext) {
        return;
      }
      const {
        replyToEventId,
        threadTarget,
        storePath,
        ctxPayload,
        replyTarget,
        sharedDmContextNotice,
      } = inboundContext;
      const tableMode = core.channel.text.resolveMarkdownTableMode({
        cfg,
        channel: "matrix",
        accountId: _route.accountId,
      });
      const mediaLocalRoots = getAgentScopedMediaLocalRoots(cfg, _route.agentId);
      const { onModelSelected, ...prefixOptions } = createReplyPrefixOptions({
        cfg,
        agentId: _route.agentId,
        channel: "matrix",
        accountId: _route.accountId,
      });
      const typingCallbacks = createTypingCallbacks({
        start: async () => {
          const { sendTypingMatrix } = await loadMatrixSendModule();
          await sendTypingMatrix(roomId, true, undefined, client);
        },
        stop: async () => {
          const { sendTypingMatrix } = await loadMatrixSendModule();
          await sendTypingMatrix(roomId, false, undefined, client);
        },
        onStartError: (err) => {
          logTypingFailure({
            log: logVerboseMessage,
            channel: "matrix",
            action: "start",
            target: roomId,
            error: err,
          });
        },
        onStopError: (err) => {
          logTypingFailure({
            log: logVerboseMessage,
            channel: "matrix",
            action: "stop",
            target: roomId,
            error: err,
          });
        },
      });
      // Matrix drafts are provider-visible before outbound modifiers run. Keep them off when a
      // hook can rewrite or cancel so the original payload cannot escape the delivery gate.
      const hookRunner = getGlobalHookRunner();
      const allowProviderPreview = !(
        (hookRunner?.hasHooks("reply_payload_sending") ?? false) ||
        (hookRunner?.hasHooks("message_sending") ?? false) ||
        (hookRunner?.hasHooks("before_agent_finalize") ?? false)
      );
      const draftController = await createMatrixDraftController({
        streaming: allowProviderPreview ? streaming : "off",
        previewToolProgressEnabled: allowProviderPreview && previewToolProgressEnabled,
        replyToMode,
        messageId,
        threadTarget,
        accountConfig: params.accountConfig,
        cfg,
        accountId: _route.accountId,
        roomId,
        client,
        logVerboseMessage,
        ...(enhancedTurnTakingEligible && params.turnTakingCoordinator
          ? {
              previewProtocol: {
                onUpdate: async (update) => {
                  await params.turnTakingCoordinator?.observeOutboundPreview({
                    roomId,
                    senderId: selfUserId,
                    ...update,
                  });
                },
              },
            }
          : {}),
      });
      const { draftStream } = draftController;
      draftControllerRef = draftController;
      let draftCleanupInFlight: Promise<void> | undefined;
      const settleCurrentDraftPresentation = () => {
        if (draftCleanupInFlight) {
          return draftCleanupInFlight;
        }
        draftCleanupInFlight = (async () => {
          draftController.cancelProgressDraft();
          if (!draftStream) {
            return;
          }
          const draftEventId = await draftStream.stop().catch(() => undefined);
          if (draftController.draftDisposition() !== "active") {
            return;
          }
          if (draftEventId) {
            await draftStream.abandon().catch(() => undefined);
            if (!(await redactMatrixDraftEvent(client, roomId, draftEventId))) {
              return;
            }
          }
          // A successful cleanup is idempotent. Failed redaction leaves the
          // controller active instead of falsely recording remote deletion.
          draftController.markDraftConsumed();
        })().finally(() => {
          draftCleanupInFlight = undefined;
        });
        return draftCleanupInFlight;
      };
      // Permanently memoize the foreground generation's cleanup. A queued
      // admission can race handler-finally, but both must await this same
      // one-shot before the queued generation resets and reopens the stream.
      let foregroundDraftCleanup: Promise<void> | undefined;
      settleForegroundDraftPresentation = () =>
        (foregroundDraftCleanup ??= settleCurrentDraftPresentation());
      const replyDispatcher = createMatrixReplyDispatcher({
        cfg,
        prefixOptions,
        humanDelay: resolveHumanDelayConfigImpl(cfg, _route.agentId),
        typingCallbacks,
        streaming,
        draftStream,
        draftController,
        client,
        roomId,
        runtime,
        textLimit,
        replyToMode,
        threadTarget,
        replyToEventId: replyToEventId ?? undefined,
        accountId: _route.accountId,
        mediaLocalRoots,
        tableMode,
        logVerboseMessage,
        enhancedTurnTakingEligible,
        ...(enhancedTurnTakingEligible && params.turnTakingCoordinator
          ? {
              enhancedFinalProtocol: {
                triggerEventId: messageId,
                onAcceptedPart: async (update: {
                  sourceEventId: string;
                  marker: MatrixOpenClawPreviewMarker;
                  body: string;
                }) => {
                  await params.turnTakingCoordinator?.observeOutboundStandaloneFinalPart({
                    roomId,
                    senderId: selfUserId,
                    ...update,
                  });
                },
                onAbandoned: async (update: {
                  responseId: string;
                  sourceEventIds: readonly string[];
                }) => {
                  await params.turnTakingCoordinator?.abandonOutboundStandaloneFinal({
                    roomId,
                    senderId: selfUserId,
                    ...update,
                  });
                },
              },
            }
          : {}),
      });
      const { deliverReply, onReplyError, turnDispatcherOptions } = replyDispatcher;
      const pinnedMainDmOwner = isDirectMessage
        ? await (async () => {
            const { liveCfg, liveDmAllowFrom } = await handlerState.resolveLiveAccountAllowlists();
            return resolvePinnedMainDmOwnerFromAllowlist({
              dmScope: liveCfg.session?.dmScope,
              allowFrom: liveDmAllowFrom,
              normalizeEntry: normalizeMatrixUserId,
            });
          })()
        : null;

      const inboundLastRouteSessionKey = resolveInboundLastRouteSessionKey({
        route: _route,
        sessionKey: _route.sessionKey,
      });
      const replayClaimAtDispatch = inboundReplayClaim;
      // Active-run deferral outlives this handler. Transfer the exact replay claim to the
      // reply lane so adoption commits it and abandonment reopens it for Matrix replay.
      const turnAdoptionLifecycle = replayClaimAtDispatch
        ? {
            admission: "exclusive" as const,
            onDeferred: () => {
              if (inboundReplayClaim !== replayClaimAtDispatch) {
                return false;
              }
              inboundReplayClaim = undefined;
              return undefined;
            },
            onAdopted: async () => {
              if (inboundReplayClaim === replayClaimAtDispatch) {
                inboundReplayClaim = undefined;
              }
              await replayClaimAtDispatch.commit();
            },
            onAbandoned: () => {
              if (inboundReplayClaim === replayClaimAtDispatch) {
                inboundReplayClaim = undefined;
              }
              replayClaimAtDispatch.release();
            },
          }
        : undefined;

      const turnResult = await core.channel.inbound.run({
        channel: "matrix",
        accountId: _route.accountId,
        raw: event,
        ...(turnAdoptionLifecycle ? { turnAdoptionLifecycle } : {}),
        adapter: {
          ingest: () => ({
            id: messageId,
            rawText: bodyText,
            textForAgent: ctxPayload.BodyForAgent,
            textForCommands: ctxPayload.CommandBody,
            raw: event,
          }),
          resolveTurn: () => ({
            cfg,
            channel: "matrix",
            accountId: _route.accountId,
            route: { agentId: _route.agentId, sessionKey: _route.sessionKey },
            ctxPayload,
            botLoopProtection,
            record: {
              updateLastRoute: isDirectMessage
                ? {
                    sessionKey: inboundLastRouteSessionKey,
                    channel: "matrix",
                    to: `room:${roomId}`,
                    accountId: _route.accountId,
                    mainDmOwnerPin:
                      inboundLastRouteSessionKey === _route.mainSessionKey && pinnedMainDmOwner
                        ? {
                            ownerRecipient: pinnedMainDmOwner,
                            senderRecipient: normalizeMatrixUserId(senderId),
                            onSkip: ({
                              ownerRecipient,
                              senderRecipient,
                            }: {
                              ownerRecipient: string;
                              senderRecipient: string;
                            }) => {
                              logVerboseMessage(
                                `matrix: skip main-session last route for ${senderRecipient} (pinned owner ${ownerRecipient})`,
                              );
                            },
                          }
                        : undefined,
                  }
                : undefined,
              onRecordError: (err) => {
                logger.warn("failed updating session meta", {
                  error: String(err),
                  storePath,
                  sessionKey: ctxPayload.SessionKey ?? _route.sessionKey,
                });
              },
            },
            afterRecord: async () => {
              if (
                sharedDmContextNotice &&
                markTrackedRoomIfFirst(sharedDmContextNoticeRooms, roomId)
              ) {
                try {
                  await client.sendMessage(roomId, {
                    msgtype: "m.notice",
                    body: sharedDmContextNotice,
                  });
                } catch (err) {
                  logVerboseMessage(
                    `matrix: failed sending shared DM session notice room=${roomId}: ${String(err)}`,
                  );
                }
              }
            },
            delivery: {
              observeMessageSent: true,
              deliver: deliverReply,
              onError: (err, info) => onReplyError(err, info as Parameters<typeof onReplyError>[1]),
            },
            dispatcherOptions: {
              ...turnDispatcherOptions,
              onSettled: () => draftController.cancelProgressDraft(),
            },
            replyOptions: (() => {
              const replyOptions: GetReplyOptions = {
                skillFilter: roomConfig?.skills,
                ...(enhancedTurnTakingEligible
                  ? {
                      // Enhanced finals are host-owned so every completed reply carries the
                      // authenticated protocol, including turns that later drain from the
                      // follow-up queue. Fence message-tool sends to this exact source
                      // room/account/thread at every redraft depth so an ordinary unmarked tool
                      // send cannot become the turn's only visible output.
                      sourceReplyDeliveryMode: "automatic" as const,
                    }
                  : {}),
                // Enhanced multi-agent rooms use one correlated preview lineage;
                // block streaming is therefore disabled for this turn only.
                disableBlockStreaming: enhancedTurnTakingEligible || !blockStreamingEnabled,
                onPartialReply: draftStream
                  ? (payload) => draftController.onPartialReply(payload.text ?? "")
                  : undefined,
                onBlockReplyQueued: draftStream
                  ? (payload, context) => {
                      if (payload.isCompactionNotice === true) {
                        return false;
                      }
                      draftController.queueDraftBlockBoundary(payload, context);
                      return false;
                    }
                  : undefined,
                // Reset draft boundary bookkeeping on assistant message
                // boundaries so post-tool blocks stream from a fresh
                // cumulative payload (payload.text resets upstream).
                onAssistantMessageStart: draftStream
                  ? () => {
                      draftController.resetDraftBlockOffsets();
                      draftController.resetPreviewToolProgress();
                      return false;
                    }
                  : undefined,
                onQueuedFollowupAdmitted: draftStream
                  ? enhancedTurnTakingEligible
                    ? async () => {
                        await settleForegroundDraftPresentation?.();
                        await draftController.resetDraftDeliveryState();
                      }
                    : draftController.resetDraftDeliveryState
                  : undefined,
                onQueuedFollowupSettled:
                  enhancedTurnTakingEligible && draftStream
                    ? settleCurrentDraftPresentation
                    : undefined,
                ...draftController.buildPreviewToolProgressReplyOptions(),
                onModelSelected,
              };
              if (!enhancedTurnTakingEligible) {
                return replyOptions;
              }
              return bindMatrixSourceFinalizationReplyOptions({
                replyOptions,
                onBeforeAgentFinalize:
                  enhancedFreshnessGateEnabled && params.turnTaking
                    ? params.turnTakingCoordinator?.createFreshnessGate({
                        cfg,
                        agentId: _route.agentId,
                        roomId,
                        threadId: thread.threadId,
                        selfUserId,
                        baselineSequence: turnTakingBaselineSequence,
                        triggerEventId: messageId,
                        initialActivePreviewResponseIds: turnTakingInitialActivePreviewResponseIds,
                        onDiscardAccepted: async () => {
                          const draftEventId = draftStream?.eventId();
                          await draftStream?.abandon();
                          // Keep a failed redaction retryable. Handler-finally owns the
                          // foreground generation and queued settlement owns a reopened
                          // generation; both skip drafts already marked consumed.
                          if (
                            !draftEventId ||
                            (await redactMatrixDraftEvent(client, roomId, draftEventId))
                          ) {
                            draftController.markDraftConsumed();
                          }
                        },
                        config: params.turnTaking,
                        log: logVerboseMessage,
                      })
                    : undefined,
              });
            })(),
          }),
        },
      });
      if (!turnResult.dispatched) {
        if (
          turnResult.admission.kind === "drop" &&
          turnResult.admission.reason === "bot-loop-protection"
        ) {
          await commitInboundEventIfClaimed();
        }
        return;
      }
      const { dispatchResult } = turnResult;
      const { queuedFinal } = dispatchResult;
      if (replyDispatcher.finalReplyDeliveryFailed()) {
        logVerboseMessage(
          `matrix: final reply delivery failed room=${roomId} id=${messageId}; keeping replay committed`,
        );
        await commitInboundEventIfClaimed();
        return;
      }
      if (!queuedFinal && replyDispatcher.nonFinalReplyDeliveryFailed()) {
        logVerboseMessage(
          `matrix: non-final reply delivery failed room=${roomId} id=${messageId}; keeping replay committed`,
        );
        await commitInboundEventIfClaimed();
        return;
      }
      // Advance the per-agent watermark now that the reply succeeded (or no reply was needed).
      // Only advance to the snapshot position — messages added during async processing remain
      // visible for the next trigger.
      if (isRoom && triggerSnapshot) {
        roomHistoryTracker.consumeHistory(
          _route.agentId,
          roomId,
          triggerSnapshot,
          messageId,
          threadRootId ? thread.threadId : undefined,
        );
      }
      if (!hasFinalInboundReplyDispatch(dispatchResult)) {
        await commitInboundEventIfClaimed();
        return;
      }
      const finalCount = resolveInboundReplyDispatchCounts(dispatchResult).final;
      logVerboseMessage(
        `matrix: delivered ${finalCount} reply${finalCount === 1 ? "" : "ies"} to ${replyTarget}`,
      );
      await commitInboundEventIfClaimed();
    } catch (err) {
      const draftController = draftControllerRef;
      if (
        draftController?.draftStream?.eventId() &&
        draftController.draftDisposition() === "active" &&
        !enhancedTurnTakingActive
      ) {
        // A Matrix-accepted preview is the only visible reply after an abort.
        draftController.markDraftRetained();
      }
      runtime.error?.(`matrix handler failed: ${String(err)}`);
    } finally {
      await releaseTurnTakingProtocolPreflight?.();
      releaseTurnTakingIngress?.();
      // Stop the draft stream timer so partial drafts don't leak if the
      // model run throws or times out mid-stream.
      await settleForegroundDraftPresentation?.();
      inboundReplayClaim?.release();
    }
  };
}
