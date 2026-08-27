import {
  bindQueuedSourceReplyDeliveryCapability,
  bindAdmittedRoomEventSourceDelivery,
  mintAutomaticRoomEventFinalCapability,
} from "../../src/auto-reply/reply/automatic-room-event-final-capability.js";
import type {
  QueuedSourceReplyDelivery,
  QueuedSourceReplyPresentationOptions,
} from "../../src/auto-reply/reply/source-finalization.types.js";
import { buildChannelInboundEventContext } from "../../src/channels/inbound-event/context.js";
import { createHostChannelInboundEventContextBuilder } from "../../src/channels/inbound-event/host-context-builder.js";
import { registerChannelAdmissionEvidenceOwner } from "../../src/channels/message-access/admission-evidence.js";
import { resolveStableChannelMessageIngress } from "../../src/channels/message-access/runtime.js";

let sourceSequence = 0;

export async function createAdmittedRoomEventSource() {
  sourceSequence += 1;
  const channelId = `room-event-source-${sourceSequence}`;
  const accountId = "default";
  const messageId = `message-${sourceSequence}`;
  const roomId = `room-${sourceSequence}`;
  const sessionKey = `agent:main:${channelId}:group:${roomId}`;
  let live = true;
  const owner = Object.freeze({
    channelId,
    record: {},
    epoch: {},
    isLive: () => live,
  });
  const disposeOwner = registerChannelAdmissionEvidenceOwner(owner);
  const channelIngress = await resolveStableChannelMessageIngress({
    channelId,
    accountId,
    subject: { stableId: "person-1" },
    conversation: { kind: "group", id: roomId },
    groupPolicy: "open",
    contextBinding: {
      agentId: "main",
      sessionKey,
      messageId,
      inboundEventKind: "room_event",
    },
  });
  const buildContext = createHostChannelInboundEventContextBuilder(
    buildChannelInboundEventContext,
    owner,
  );
  const context = await buildContext({
    channel: channelId,
    accountId,
    messageId,
    from: `${channelId}:person-1`,
    sender: { id: "person-1" },
    conversation: { kind: "group", id: roomId },
    route: { agentId: "main", routeSessionKey: sessionKey },
    reply: { to: `${channelId}:${roomId}` },
    message: { rawBody: "hello", inboundEventKind: "room_event" },
    channelIngress,
  });
  bindAdmittedRoomEventSourceDelivery({
    context,
    channelId,
    accountId,
    messageId,
  });
  const capability = mintAutomaticRoomEventFinalCapability(context);
  if (!capability) {
    disposeOwner();
    throw new Error("expected admitted room-event source capability");
  }

  return {
    capability,
    context,
    bindNextDispatchAttempt() {
      bindAdmittedRoomEventSourceDelivery({
        context,
        channelId,
        accountId,
        messageId,
      });
    },
    createQueuedSourceReplyDelivery(params: {
      deliver: QueuedSourceReplyDelivery["deliver"];
      presentationOptions?: QueuedSourceReplyPresentationOptions;
    }): QueuedSourceReplyDelivery {
      const queued = {
        deliver: params.deliver,
        presentationOptions: params.presentationOptions ?? {},
      };
      bindQueuedSourceReplyDeliveryCapability({ queued, capability, context });
      return queued;
    },
    retire() {
      live = false;
      disposeOwner();
    },
  };
}
