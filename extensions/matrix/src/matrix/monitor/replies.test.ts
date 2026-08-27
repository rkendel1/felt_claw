// Matrix tests cover replies plugin behavior.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginRuntime, RuntimeEnv } from "../../../runtime-api.js";
import {
  MATRIX_OPENCLAW_PREVIEW_KEY,
  type MatrixOpenClawPreviewMarker,
} from "../preview-protocol.js";
import type { MatrixClient } from "../sdk.js";

const sendMessageMatrixMock = vi.hoisted(() => vi.fn());
const chunkMatrixTextMock = vi.hoisted(() =>
  vi.fn((text: string, _opts?: unknown) => ({
    trimmedText: text.trim(),
    convertedText: text,
    singleEventLimit: 4000,
    fitsInSingleEvent: true,
    chunks: text ? [text] : [],
  })),
);

vi.mock("../send.js", () => ({
  chunkMatrixText: (text: string, opts?: unknown) => chunkMatrixTextMock(text, opts),
  sendMessageMatrix: (to: string, message: string, opts?: unknown) =>
    sendMessageMatrixMock(to, message, opts),
}));

vi.mock("../accounts.js", () => ({
  listMatrixAccountIds: () => ["alpha", "beta"],
  resolveMatrixAccount: ({ accountId }: { accountId: string }) => ({
    accountId,
    enabled: true,
    configured: true,
  }),
}));

vi.mock("./route.js", () => ({
  resolveMatrixInboundRoute: ({ accountId }: { accountId: string }) => ({
    route: {
      accountId,
      agentId: `agent-${accountId}`,
      sessionKey: `agent:${accountId}:main`,
    },
  }),
}));

import { setMatrixRuntime } from "../../runtime.js";
import { deliverMatrixReplies } from "./replies.js";
import { createMatrixTurnTakingCoordinator } from "./turn-taking-coordinator.js";

let nextMessageId = 0;

async function resolveMockMatrixSend(_to: string, message: string, opts?: Record<string, unknown>) {
  nextMessageId += 1;
  const messageId = `mx-${nextMessageId}`;
  const mediaUrl = typeof opts?.mediaUrl === "string" ? opts.mediaUrl : "unknown";
  const content = message || `media:${mediaUrl}`;
  const result = {
    messageId,
    roomId: "room:1",
    primaryMessageId: messageId,
    receipt: {
      primaryPlatformMessageId: messageId,
      platformMessageIds: [messageId],
      parts: [{ platformMessageId: messageId, kind: "text" as const, index: 0 }],
      sentAt: 1,
    },
    content,
  };
  const onDeliveryResult = opts?.onDeliveryResult;
  if (typeof onDeliveryResult === "function") {
    await onDeliveryResult(result);
  }
  return result;
}

function sendCall(index: number) {
  const call = sendMessageMatrixMock.mock.calls.at(index);
  if (!call) {
    throw new Error(`Expected send call at index ${index}`);
  }
  return call;
}

function sendOptions(index: number): Record<string, unknown> {
  const options = sendCall(index)[2];
  if (!options || typeof options !== "object") {
    throw new Error(`Expected send options at call ${index}`);
  }
  return options as Record<string, unknown>;
}

function registerCoordinatorMonitor(
  coordinator: ReturnType<typeof createMatrixTurnTakingCoordinator>,
  accountId: string,
  joined: string[],
) {
  coordinator.registerMonitor({
    accountId,
    userId: `@${accountId}:example.org`,
    homeserver: "https://matrix.example.org",
    client: {
      getJoinedRoomMembers: vi.fn(async () => joined),
      getEvent: vi.fn(),
      getRelations: vi.fn(),
    } as never,
    core: {
      channel: { routing: { resolveAgentRoute: vi.fn() } },
      agent: {
        resolveAgentIdentity: (_cfg: unknown, agentId: string) => ({ name: agentId.toUpperCase() }),
      },
    } as never,
    log: vi.fn(),
  });
}

describe("deliverMatrixReplies", () => {
  const cfg = { channels: { matrix: {} } };
  const loadConfigMock = vi.fn(() => ({}));
  const resolveMarkdownTableModeMock = vi.fn<(params: unknown) => string>(() => "code");
  const convertMarkdownTablesMock = vi.fn((text: string) => text);
  const resolveChunkModeMock = vi.fn<
    (cfg: unknown, channel: unknown, accountId?: unknown) => string
  >(() => "length");
  const chunkMarkdownTextWithModeMock = vi.fn((text: string) => [text]);

  const runtimeStub = {
    config: {
      current: () => loadConfigMock(),
    },
    channel: {
      text: {
        resolveMarkdownTableMode: (params: unknown) => resolveMarkdownTableModeMock(params),
        resolveTextChunkLimit: () => 4000,
        convertMarkdownTables: (text: string) => convertMarkdownTablesMock(text),
        resolveChunkMode: (cfgLocal: unknown, channel: unknown, accountId?: unknown) =>
          resolveChunkModeMock(cfgLocal, channel, accountId),
        chunkMarkdownTextWithMode: (text: string) => chunkMarkdownTextWithModeMock(text),
      },
    },
    logging: {
      shouldLogVerbose: () => false,
    },
  } as unknown as PluginRuntime;

  const runtimeEnv: RuntimeEnv = {
    log: vi.fn(),
    error: vi.fn(),
  } as unknown as RuntimeEnv;

  beforeEach(() => {
    vi.clearAllMocks();
    nextMessageId = 0;
    sendMessageMatrixMock.mockReset().mockImplementation(resolveMockMatrixSend);
    setMatrixRuntime(runtimeStub);
    chunkMatrixTextMock.mockReset().mockImplementation((text: string) => ({
      trimmedText: text.trim(),
      convertedText: text,
      singleEventLimit: 4000,
      fitsInSingleEvent: true,
      chunks: text ? [text] : [],
    }));
  });

  const offModeReplyCases: Array<{
    name: string;
    reply: Parameters<typeof deliverMatrixReplies>[0]["replies"][number];
    expectedReplyToId?: string;
    threadId?: string;
  }> = [
    {
      name: "an explicit reply tag",
      reply: { text: "hello", replyToId: "$chosen", replyToTag: true },
      expectedReplyToId: "$chosen",
    },
    {
      name: "an explicit current-message reply",
      reply: { text: "hello", replyToId: "$chosen", replyToCurrent: true },
      expectedReplyToId: "$chosen",
    },
    {
      name: "an implicit payload reply",
      reply: { text: "hello", replyToId: "$implicit" },
    },
    {
      name: "an ambient implicit reply",
      reply: { text: "hello" },
    },
    {
      name: "a status notice whose explicit reply was stripped upstream",
      reply: { text: "hello", replyToCurrent: true, isCompactionNotice: true },
    },
    {
      name: "a thread's ambient fallback reply",
      reply: { text: "hello" },
      expectedReplyToId: "$ambient",
      threadId: "$thread",
    },
  ];

  it.each(offModeReplyCases)(
    "encodes the actual Matrix provider reply relation for $name when replyToMode=off",
    async ({ reply, expectedReplyToId, threadId }) => {
      const actualSend = await vi.importActual<typeof import("../send.js")>("../send.js");
      sendMessageMatrixMock.mockImplementation(actualSend.sendMessageMatrix);
      const sendMessage = vi.fn(
        async (_roomId: string, _content: Record<string, unknown>) => "$sent",
      );
      const client = {
        sendMessage,
        prepareRoomForMessageSend: async () => "m.room.message",
        getJoinedRoomMembers: async () => [],
        getUserId: async () => "@bot:example.org",
      } as unknown as MatrixClient;

      const result = await deliverMatrixReplies({
        cfg,
        replies: [reply],
        roomId: "!room:example.org",
        client,
        runtime: runtimeEnv,
        textLimit: 4000,
        replyToMode: "off",
        replyToId: "$ambient",
        threadId,
      });

      expect(result.visibleReplySent).toBe(true);
      expect(sendMessage).toHaveBeenCalledOnce();
      const content = sendMessage.mock.calls[0]?.[1];
      const relation = content?.["m.relates_to"] as
        | { "m.in_reply_to"?: { event_id?: string }; event_id?: string }
        | undefined;
      expect(relation?.["m.in_reply_to"]?.event_id).toBe(expectedReplyToId);
      if (threadId) {
        expect(relation?.event_id).toBe(threadId);
      }
    },
  );

  it("keeps replyToId on first reply only when replyToMode=first", async () => {
    chunkMatrixTextMock.mockImplementation((text: string) => ({
      trimmedText: text.trim(),
      convertedText: text,
      singleEventLimit: 4000,
      fitsInSingleEvent: true,
      chunks: text.split("|"),
    }));

    await deliverMatrixReplies({
      cfg,
      replies: [
        { text: "first-a|first-b", replyToId: "reply-1" },
        { text: "second", replyToId: "reply-2" },
      ],
      roomId: "room:1",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "first",
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledTimes(3);
    expect(sendOptions(0).replyToId).toBe("reply-1");
    expect(sendOptions(0).threadId).toBeUndefined();
    expect(sendOptions(1).replyToId).toBe("reply-1");
    expect(sendOptions(1).threadId).toBeUndefined();
    expect(sendOptions(2).replyToId).toBeUndefined();
    expect(sendOptions(2).threadId).toBeUndefined();
  });

  it("honors a payload-explicit replyToId when implicit reply mode is off", async () => {
    await deliverMatrixReplies({
      cfg,
      replies: [{ text: "explicit reply", replyToId: "$explicit", replyToIdSource: "explicit" }],
      roomId: "room:1",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
      replyToId: "$implicit-disabled",
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledOnce();
    expect(sendOptions(0).replyToId).toBe("$explicit");
  });

  it("shares the first reply across separately dispatched, chunked payloads", async () => {
    chunkMatrixTextMock.mockImplementation((text: string) => ({
      trimmedText: text.trim(),
      convertedText: text,
      singleEventLimit: 4000,
      fitsInSingleEvent: true,
      chunks: text.split("|"),
    }));
    const hasRepliedRef = { value: false };
    const delivery = {
      cfg,
      roomId: "room:1",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "first" as const,
      replyToId: "reply-1",
      hasRepliedRef,
    };

    await deliverMatrixReplies({ ...delivery, replies: [{ text: "first-a|first-b" }] });
    await deliverMatrixReplies({ ...delivery, replies: [{ text: "second" }] });

    expect(sendMessageMatrixMock).toHaveBeenCalledTimes(3);
    expect(sendOptions(0).replyToId).toBe("reply-1");
    expect(sendOptions(1).replyToId).toBe("reply-1");
    expect(sendOptions(2).replyToId).toBeUndefined();
    expect(hasRepliedRef.value).toBe(true);
  });

  it.each(["first", "off"] as const)(
    "preserves explicit replies after shared reply state is consumed when replyToMode=%s",
    async (replyToMode) => {
      const hasRepliedRef = { value: false };
      const delivery = {
        cfg,
        roomId: "room:1",
        client: {} as MatrixClient,
        runtime: runtimeEnv,
        textLimit: 4000,
        replyToMode,
        replyToId: "ambient-reply",
        hasRepliedRef,
      };

      await deliverMatrixReplies({
        ...delivery,
        replies: [
          {
            text: "consume implicit slot",
            replyToId: "first-reply",
            ...(replyToMode === "off" ? { replyToTag: true } : {}),
          },
        ],
      });
      await deliverMatrixReplies({
        ...delivery,
        replies: [{ text: "explicit tag", replyToId: "tag-reply", replyToTag: true }],
      });
      await deliverMatrixReplies({
        ...delivery,
        replies: [{ text: "explicit current", replyToId: "current-reply", replyToCurrent: true }],
      });
      await deliverMatrixReplies({ ...delivery, replies: [{ text: "implicit follow-up" }] });

      expect(hasRepliedRef.value).toBe(true);
      expect(sendMessageMatrixMock).toHaveBeenCalledTimes(4);
      expect(sendOptions(0).replyToId).toBe("first-reply");
      expect(sendOptions(1).replyToId).toBe("tag-reply");
      expect(sendOptions(2).replyToId).toBe("current-reply");
      expect(sendOptions(3).replyToId).toBeUndefined();
    },
  );

  it("does not consume the first reply when Matrix delivery fails", async () => {
    const hasRepliedRef = { value: false };
    const delivery = {
      cfg,
      replies: [{ text: "retry me" }],
      roomId: "room:1",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "first" as const,
      replyToId: "reply-1",
      hasRepliedRef,
    };
    sendMessageMatrixMock.mockRejectedValueOnce(new Error("Matrix unavailable"));

    await expect(deliverMatrixReplies(delivery)).rejects.toThrow("Matrix unavailable");
    expect(hasRepliedRef.value).toBe(false);

    await expect(deliverMatrixReplies(delivery)).resolves.toMatchObject({
      visibleReplySent: true,
    });
    expect(sendOptions(0).replyToId).toBe("reply-1");
    expect(sendOptions(1).replyToId).toBe("reply-1");
    expect(hasRepliedRef.value).toBe(true);
  });

  it("returns ordered provider receipts and visible content for a chunked reply", async () => {
    chunkMatrixTextMock.mockImplementation((text: string) => ({
      trimmedText: text.trim(),
      convertedText: text,
      singleEventLimit: 4000,
      fitsInSingleEvent: true,
      chunks: text.split("|"),
    }));

    const result = await deliverMatrixReplies({
      cfg,
      replies: [{ text: "first|second" }],
      roomId: "room:1",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
    });

    expect(result).toMatchObject({
      messageIds: ["mx-1", "mx-2"],
      visibleReplySent: true,
      content: "first\nsecond",
    });
    expect(result.receipt?.primaryPlatformMessageId).toBe("mx-1");
  });

  it("preserves the accepted prefix when a later Matrix event fails", async () => {
    chunkMatrixTextMock.mockImplementation((text: string) => ({
      trimmedText: text.trim(),
      convertedText: text,
      singleEventLimit: 4000,
      fitsInSingleEvent: true,
      chunks: text.split("|"),
    }));
    let sendCount = 0;
    sendMessageMatrixMock.mockImplementation(async (...args: unknown[]) => {
      sendCount += 1;
      if (sendCount === 2) {
        throw new Error("second event failed");
      }
      return await resolveMockMatrixSend(
        String(args[0]),
        String(args[1]),
        args[2] as Record<string, unknown> | undefined,
      );
    });

    const error = await deliverMatrixReplies({
      cfg,
      replies: [{ text: "first|second", replyToId: "reply-1" }],
      roomId: "room:1",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "first",
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: "CHANNEL_PARTIAL_DELIVERY",
      deliveryResult: {
        messageIds: ["mx-1"],
        visibleReplySent: true,
        content: "first",
      },
    });
  });

  it("returns an explicit non-visible result when every reply is suppressed", async () => {
    const result = await deliverMatrixReplies({
      cfg,
      replies: [{ text: "<think>hidden</think>" }],
      roomId: "room:1",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
    });

    expect(result).toEqual({
      visibleReplySent: false,
      suppression: { reason: "no_visible_result" },
    });
    expect(sendMessageMatrixMock).not.toHaveBeenCalled();
  });

  it("preserves native thread fallback after the first reply has been consumed", async () => {
    const hasRepliedRef = { value: true };

    await deliverMatrixReplies({
      cfg,
      replies: [{ text: "thread follow-up" }],
      roomId: "room:3",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "first",
      replyToId: "reply-thread",
      threadId: "thread-77",
      hasRepliedRef,
    });

    expect(sendOptions(0).replyToId).toBe("reply-thread");
    expect(sendOptions(0).threadId).toBe("thread-77");
  });

  it("keeps replyToId on every reply when replyToMode=all", async () => {
    await deliverMatrixReplies({
      cfg,
      replies: [
        {
          text: "caption",
          mediaUrls: ["https://example.com/a.jpg", "https://example.com/b.jpg"],
          replyToId: "reply-media",
          audioAsVoice: true,
        },
        { text: "plain", replyToId: "reply-text" },
      ],
      roomId: "room:2",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "all",
      mediaLocalRoots: ["/tmp/openclaw-matrix-test"],
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledTimes(3);
    expect(sendCall(0)[0]).toBe("room:2");
    expect(sendCall(0)[1]).toBe("caption");
    expect(sendOptions(0).mediaUrl).toBe("https://example.com/a.jpg");
    expect(sendOptions(0).mediaLocalRoots).toEqual(["/tmp/openclaw-matrix-test"]);
    expect(sendOptions(0).replyToId).toBe("reply-media");
    expect(sendCall(1)[0]).toBe("room:2");
    expect(sendCall(1)[1]).toBe("");
    expect(sendOptions(1).mediaUrl).toBe("https://example.com/b.jpg");
    expect(sendOptions(1).mediaLocalRoots).toEqual(["/tmp/openclaw-matrix-test"]);
    expect(sendOptions(1).replyToId).toBe("reply-media");
    expect(sendOptions(2).replyToId).toBe("reply-text");
  });

  it("uses singular media when plural media entries are blank", async () => {
    await deliverMatrixReplies({
      cfg,
      replies: [
        {
          text: "caption",
          mediaUrl: "https://example.com/fallback.jpg",
          mediaUrls: ["   "],
        },
      ],
      roomId: "room:2",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledOnce();
    expect(sendOptions(0).mediaUrl).toBe("https://example.com/fallback.jpg");
  });

  it("reports blank-only media as missing instead of silently suppressing it", async () => {
    const result = await deliverMatrixReplies({
      cfg,
      replies: [{ mediaUrls: ["   "] }],
      roomId: "room:2",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
    });

    expect(runtimeEnv.error).toHaveBeenCalledWith("matrix reply missing text/media");
    expect(sendMessageMatrixMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      visibleReplySent: false,
      suppression: { reason: "no_visible_result" },
    });
  });

  it("reports blank text with blank-only media as missing", async () => {
    const result = await deliverMatrixReplies({
      cfg,
      replies: [{ text: "   ", mediaUrls: ["   "] }],
      roomId: "room:2",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
    });

    expect(runtimeEnv.error).toHaveBeenCalledWith("matrix reply missing text/media");
    expect(sendMessageMatrixMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      visibleReplySent: false,
      suppression: { reason: "no_visible_result" },
    });
  });

  it("keeps replyToId when threadId is set so Matrix can send fallback metadata", async () => {
    chunkMatrixTextMock.mockImplementation((text: string) => ({
      trimmedText: text.trim(),
      convertedText: text,
      singleEventLimit: 4000,
      fitsInSingleEvent: true,
      chunks: text.split("|"),
    }));

    await deliverMatrixReplies({
      cfg,
      replies: [{ text: "hello|thread" }],
      roomId: "room:3",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
      threadId: "thread-77",
      replyToId: "reply-thread",
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledTimes(2);
    expect(sendOptions(0).replyToId).toBe("reply-thread");
    expect(sendOptions(0).threadId).toBe("thread-77");
    expect(sendOptions(1).replyToId).toBe("reply-thread");
    expect(sendOptions(1).threadId).toBe("thread-77");
  });

  it("suppresses reasoning-only text before Matrix sends", async () => {
    await deliverMatrixReplies({
      cfg,
      replies: [
        { text: "Reasoning:\n_hidden_" },
        { text: "<think>still hidden</think>" },
        { text: "<mm:think>MiniMax private reasoning</mm:think>" },
        { text: "<mm:thought>MiniMax private thought</mm:thought>" },
        { text: "<antml:thinking>Anthropic private reasoning</antml:thinking>" },
        { text: "Visible answer" },
      ],
      roomId: "room:5",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledTimes(1);
    expect(sendCall(0)[0]).toBe("room:5");
    expect(sendCall(0)[1]).toBe("Visible answer");
    expect(sendOptions(0).cfg).toBe(cfg);
  });

  it("delivers literal reasoning tags inside Markdown code", async () => {
    const text = "Use `<mm:think>example</mm:think>` literally.";

    await deliverMatrixReplies({
      cfg,
      replies: [{ text }],
      roomId: "room:5",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledTimes(1);
    expect(sendCall(0)[1]).toBe(text);
  });

  it("strips namespaced reasoning while delivering visible Matrix replies", async () => {
    await deliverMatrixReplies({
      cfg,
      replies: [
        { text: "<mm:think>MiniMax private reasoning</mm:think>Visible MiniMax answer" },
        { text: "<antml:thinking>Anthropic private reasoning</antml:thinking>Visible answer" },
        { text: "<br>Visible HTML answer<mm:think>MiniMax private reasoning</mm:think>" },
        { text: "Visible safe answer<mm:think>unfinished private reasoning" },
        { text: "Visible answer<think>old reasoning</think><think>unfinished private reasoning" },
        { text: "<thinking>private reasoning</think>Visible alias answer" },
        { text: "<final>Visible final answer" },
      ],
      roomId: "room:5",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledTimes(7);
    expect(sendCall(0)[1]).toBe("Visible MiniMax answer");
    expect(sendCall(1)[1]).toBe("Visible answer");
    expect(sendCall(2)[1]).toBe("<br>Visible HTML answer");
    expect(sendCall(3)[1]).toBe("Visible safe answer");
    expect(sendCall(4)[1]).toBe("Visible answer");
    expect(sendCall(5)[1]).toBe("Visible alias answer");
    expect(sendCall(6)[1]).toBe("Visible final answer");
  });

  it("preserves significant whitespace in visible Markdown replies", async () => {
    const text = "    indented Markdown code\n\nVisible line with a hard break  \nnext line";

    await deliverMatrixReplies({
      cfg,
      replies: [{ text }],
      roomId: "room:5",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledTimes(1);
    expect(sendCall(0)[1]).toBe(text);
    expect(chunkMatrixTextMock).toHaveBeenCalledWith(
      text,
      expect.objectContaining({ preserveWhitespace: true }),
    );
  });

  it("delivers Matrix media without a reasoning-only caption", async () => {
    await deliverMatrixReplies({
      cfg,
      replies: [
        {
          text: "<mm:think>MiniMax private reasoning</mm:think>",
          mediaUrl: "https://example.com/a.jpg",
        },
      ],
      roomId: "room:5",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledTimes(1);
    expect(sendCall(0)[1]).toBe("");
    expect(sendOptions(0).mediaUrl).toBe("https://example.com/a.jpg");
  });

  it("uses supplied cfg for chunking and send delivery without reloading runtime config", async () => {
    const explicitCfg = {
      channels: {
        matrix: {
          accounts: {
            ops: {
              chunkMode: "newline",
            },
          },
        },
      },
    };
    loadConfigMock.mockImplementation(() => {
      throw new Error("deliverMatrixReplies should not reload runtime config when cfg is provided");
    });

    await deliverMatrixReplies({
      cfg: explicitCfg,
      replies: [{ text: "hello", replyToId: "reply-1" }],
      roomId: "room:4",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "all",
      accountId: "ops",
    });

    expect(loadConfigMock).not.toHaveBeenCalled();
    expect(chunkMatrixTextMock).toHaveBeenCalledWith("hello", {
      cfg: explicitCfg,
      accountId: "ops",
      tableMode: "code",
      preserveWhitespace: true,
    });
    expect(sendCall(0)[0]).toBe("room:4");
    expect(sendCall(0)[1]).toBe("hello");
    expect(sendOptions(0).cfg).toBe(explicitCfg);
    expect(sendOptions(0).accountId).toBe("ops");
    expect(sendOptions(0).replyToId).toBe("reply-1");
  });

  it("passes raw media captions through to sendMessageMatrix without pre-converting them", async () => {
    convertMarkdownTablesMock.mockImplementation((text: string) => `converted:${text}`);

    await deliverMatrixReplies({
      cfg,
      replies: [{ text: "caption", mediaUrl: "https://example.com/a.jpg" }],
      roomId: "room:6",
      client: {} as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
    });

    expect(sendCall(0)[0]).toBe("room:6");
    expect(sendCall(0)[1]).toBe("caption");
    expect(sendOptions(0).mediaUrl).toBe("https://example.com/a.jpg");
  });

  it("marks chunked text as one correlated standalone final", async () => {
    chunkMatrixTextMock.mockImplementation((text: string) => ({
      trimmedText: text.trim(),
      convertedText: text,
      singleEventLimit: 4,
      fitsInSingleEvent: false,
      chunks: text.split("|"),
    }));
    const onAcceptedPart = vi.fn();
    const onLogicalFinalAccepted = vi.fn();
    await expect(
      deliverMatrixReplies({
        cfg,
        replies: [{ text: "first|second" }],
        roomId: "room:enhanced",
        client: { redactEvent: vi.fn() } as unknown as MatrixClient,
        runtime: runtimeEnv,
        textLimit: 4,
        replyToMode: "off",
        enhancedFinalProtocol: {
          triggerEventId: "$trigger",
          createResponseId: () => "response-multipart",
          onLogicalFinalAccepted,
          onAcceptedPart,
          onAbandoned: vi.fn(),
        },
      }),
    ).resolves.toMatchObject({ content: "first\nsecond" });

    const firstMarker = (sendOptions(0).extraContent as Record<string, unknown>)[
      MATRIX_OPENCLAW_PREVIEW_KEY
    ];
    const secondMarker = (sendOptions(1).extraContent as Record<string, unknown>)[
      MATRIX_OPENCLAW_PREVIEW_KEY
    ];
    expect(firstMarker).toMatchObject({
      responseId: "response-multipart",
      state: "final",
      partIndex: 0,
      partCount: 2,
    });
    expect(secondMarker).toMatchObject({
      responseId: "response-multipart",
      state: "final",
      partIndex: 1,
      partCount: 2,
    });
    expect(onAcceptedPart).toHaveBeenCalledTimes(2);
    expect(onLogicalFinalAccepted).toHaveBeenCalledExactlyOnceWith({
      responseId: "response-multipart",
    });
  });

  it("materializes a location-only host final into a visible authenticated Matrix final", async () => {
    const onAcceptedPart = vi.fn();
    const onLogicalFinalAccepted = vi.fn();

    await expect(
      deliverMatrixReplies({
        cfg,
        replies: [{ location: { latitude: 31.778, longitude: 35.235 } }],
        roomId: "room:enhanced",
        client: { redactEvent: vi.fn() } as unknown as MatrixClient,
        runtime: runtimeEnv,
        textLimit: 4000,
        replyToMode: "off",
        enhancedFinalProtocol: {
          triggerEventId: "$trigger",
          createResponseId: () => "response-location",
          onLogicalFinalAccepted,
          onAcceptedPart,
          onAbandoned: vi.fn(),
        },
      }),
    ).resolves.toMatchObject({
      visibleReplySent: true,
      content: "📍 31.778000, 35.235000",
    });

    expect(sendCall(0)[1]).toBe("📍 31.778000, 35.235000");
    expect(
      (sendOptions(0).extraContent as Record<string, unknown>)[MATRIX_OPENCLAW_PREVIEW_KEY],
    ).toMatchObject({
      responseId: "response-location",
      state: "final",
      partIndex: 0,
      partCount: 1,
    });
    expect(onAcceptedPart).toHaveBeenCalledOnce();
    expect(onLogicalFinalAccepted).toHaveBeenCalledExactlyOnceWith({
      responseId: "response-location",
    });
  });

  it("materializes a presentation-only host final with native Matrix metadata", async () => {
    const presentation = {
      title: "Choose one",
      blocks: [
        {
          type: "buttons" as const,
          buttons: [{ label: "Yes", value: "yes" }],
        },
      ],
    };

    await deliverMatrixReplies({
      cfg,
      replies: [{ presentation }],
      roomId: "room:enhanced",
      client: { redactEvent: vi.fn() } as unknown as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
      enhancedFinalProtocol: {
        triggerEventId: "$trigger",
        createResponseId: () => "response-presentation",
        onLogicalFinalAccepted: vi.fn(),
        onAcceptedPart: vi.fn(),
        onAbandoned: vi.fn(),
      },
    });

    expect(String(sendCall(0)[1])).toContain("Choose one");
    const extraContent = sendOptions(0).extraContent as Record<string, unknown>;
    expect(extraContent["com.openclaw.presentation"]).toEqual({
      ...presentation,
      version: 1,
      type: "message.presentation",
    });
    expect(extraContent[MATRIX_OPENCLAW_PREVIEW_KEY]).toMatchObject({
      responseId: "response-presentation",
      state: "final",
    });
  });

  it("indexes only deliverable final chunks contiguously so the receiver can promote them", async () => {
    chunkMatrixTextMock.mockImplementation((text: string) => ({
      trimmedText: text.trim(),
      convertedText: text,
      singleEventLimit: 4,
      fitsInSingleEvent: false,
      chunks: ["first", " \n\t ", "second", "\t"],
    }));
    const onLogicalFinalAccepted = vi.fn();
    await deliverMatrixReplies({
      cfg,
      replies: [{ text: "first and second" }],
      roomId: "!whitespace-final:example.org",
      client: { redactEvent: vi.fn() } as unknown as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4,
      replyToMode: "off",
      enhancedFinalProtocol: {
        triggerEventId: "$trigger",
        createResponseId: () => "response-whitespace",
        onLogicalFinalAccepted,
        onAcceptedPart: vi.fn(),
        onAbandoned: vi.fn(),
      },
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledTimes(2);
    const markers = [0, 1].map(
      (index) =>
        (sendOptions(index).extraContent as Record<string, unknown>)[
          MATRIX_OPENCLAW_PREVIEW_KEY
        ] as MatrixOpenClawPreviewMarker,
    );
    expect(markers.map((marker) => marker.partIndex)).toEqual([0, 1]);
    expect(markers.map((marker) => marker.partCount)).toEqual([2, 2]);
    expect(onLogicalFinalAccepted).toHaveBeenCalledExactlyOnceWith({
      responseId: "response-whitespace",
    });

    const coordinator = createMatrixTurnTakingCoordinator();
    const joined = ["@alpha:example.org", "@beta:example.org"];
    registerCoordinatorMonitor(coordinator, "alpha", joined);
    registerCoordinatorMonitor(coordinator, "beta", joined);
    const receiverEvent = (index: number) => ({
      event_id: `mx-${index + 1}`,
      sender: "@alpha:example.org",
      type: "m.room.message",
      origin_server_ts: Date.now(),
      content: {
        msgtype: "m.text",
        body: String(sendCall(index)[1]),
        ...(sendOptions(index).extraContent as Record<string, unknown>),
      },
    });
    await expect(
      coordinator.interceptPreviewEvent({
        cfg: cfg as never,
        roomId: "!whitespace-final:example.org",
        accountId: "beta",
        event: receiverEvent(0),
      }),
    ).resolves.toEqual({ kind: "consume", reason: "standalone final awaiting parts" });
    await expect(
      coordinator.interceptPreviewEvent({
        cfg: cfg as never,
        roomId: "!whitespace-final:example.org",
        accountId: "beta",
        event: receiverEvent(1),
      }),
    ).resolves.toMatchObject({
      kind: "promote",
      event: { event_id: "mx-1", content: { body: "first\nsecond" } },
    });
  });

  it("tombstones and redacts an incomplete standalone multipart send", async () => {
    chunkMatrixTextMock.mockImplementation((text: string) => ({
      trimmedText: text.trim(),
      convertedText: text,
      singleEventLimit: 4,
      fitsInSingleEvent: false,
      chunks: text.split("|"),
    }));
    let attempts = 0;
    sendMessageMatrixMock.mockImplementation(async (...args: unknown[]) => {
      attempts += 1;
      if (attempts === 2) {
        throw new Error("second part failed");
      }
      return await resolveMockMatrixSend(
        String(args[0]),
        String(args[1]),
        args[2] as Record<string, unknown> | undefined,
      );
    });
    const onAbandoned = vi.fn();
    const redactEvent = vi.fn().mockResolvedValue("$redaction");

    await expect(
      deliverMatrixReplies({
        cfg,
        replies: [{ text: "first|second" }],
        roomId: "room:enhanced",
        client: { redactEvent } as unknown as MatrixClient,
        runtime: runtimeEnv,
        textLimit: 4,
        replyToMode: "off",
        enhancedFinalProtocol: {
          triggerEventId: "$trigger",
          createResponseId: () => "response-partial",
          onAcceptedPart: vi.fn(),
          onAbandoned,
        },
      }),
    ).rejects.toMatchObject({ code: "CHANNEL_PARTIAL_DELIVERY" });
    expect(onAbandoned).toHaveBeenCalledWith({
      responseId: "response-partial",
      sourceEventIds: ["mx-1"],
    });
    expect(redactEvent).toHaveBeenCalledWith("room:enhanced", "mx-1", "Incomplete enhanced final");
  });

  it("fails closed before sending an unbounded enhanced multipart final", async () => {
    chunkMatrixTextMock.mockImplementation((text: string) => ({
      trimmedText: text.trim(),
      convertedText: text,
      singleEventLimit: 1,
      fitsInSingleEvent: false,
      chunks: Array.from({ length: 65 }, (_, index) => String(index)),
    }));
    await expect(
      deliverMatrixReplies({
        cfg,
        replies: [{ text: "too large" }],
        roomId: "room:enhanced",
        client: { redactEvent: vi.fn() } as unknown as MatrixClient,
        runtime: runtimeEnv,
        textLimit: 1,
        replyToMode: "off",
        enhancedFinalProtocol: {
          triggerEventId: "$trigger",
          onAcceptedPart: vi.fn(),
          onAbandoned: vi.fn(),
        },
      }),
    ).rejects.toThrow("maximum is 64");
    expect(sendMessageMatrixMock).not.toHaveBeenCalled();
  });

  it("sends one authenticated text final and non-triggering ancillary media", async () => {
    const onAcceptedPart = vi.fn();
    await deliverMatrixReplies({
      cfg,
      replies: [
        {
          text: "Here is the recording",
          mediaUrls: ["https://example.com/a.mp3", "https://example.com/b.mp3"],
          audioAsVoice: true,
        },
      ],
      roomId: "room:enhanced",
      client: { redactEvent: vi.fn() } as unknown as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
      enhancedFinalProtocol: {
        triggerEventId: "$trigger",
        createResponseId: () => "response-media",
        onAcceptedPart,
        onAbandoned: vi.fn(),
      },
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledTimes(3);
    expect(sendCall(0)[1]).toBe("Here is the recording");
    expect(
      (sendOptions(0).extraContent as Record<string, unknown>)[MATRIX_OPENCLAW_PREVIEW_KEY],
    ).toMatchObject({ state: "final", responseId: "response-media" });
    expect(sendCall(1)[1]).toBe("");
    expect(
      (sendOptions(1).extraContent as Record<string, unknown>)[MATRIX_OPENCLAW_PREVIEW_KEY],
    ).toMatchObject({ state: "ancillary", responseId: "response-media" });
    expect(
      (sendOptions(2).extraContent as Record<string, unknown>)[MATRIX_OPENCLAW_PREVIEW_KEY],
    ).toMatchObject({ state: "ancillary", responseId: "response-media" });
    expect(onAcceptedPart).toHaveBeenCalledOnce();
  });

  it("marks later reply payloads ancillary after one logical final", async () => {
    const onAcceptedPart = vi.fn();
    await deliverMatrixReplies({
      cfg,
      replies: [{ text: "The answer" }, { mediaUrl: "https://example.com/result.png" }],
      roomId: "room:enhanced",
      client: { redactEvent: vi.fn() } as unknown as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
      enhancedFinalProtocol: {
        triggerEventId: "$trigger",
        createResponseId: () => "response-one-final",
        onAcceptedPart,
        onAbandoned: vi.fn(),
      },
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledTimes(2);
    expect(
      (sendOptions(0).extraContent as Record<string, unknown>)[MATRIX_OPENCLAW_PREVIEW_KEY],
    ).toMatchObject({ state: "final", responseId: "response-one-final" });
    expect(
      (sendOptions(1).extraContent as Record<string, unknown>)[MATRIX_OPENCLAW_PREVIEW_KEY],
    ).toMatchObject({ state: "ancillary", responseId: "response-one-final" });
    expect(onAcceptedPart).toHaveBeenCalledOnce();
  });

  it("uses a media-only payload as the one logical final", async () => {
    const onAcceptedPart = vi.fn();
    await deliverMatrixReplies({
      cfg,
      replies: [{ mediaUrl: "https://example.com/answer.mp3", audioAsVoice: true }],
      roomId: "room:enhanced",
      client: { redactEvent: vi.fn() } as unknown as MatrixClient,
      runtime: runtimeEnv,
      textLimit: 4000,
      replyToMode: "off",
      enhancedFinalProtocol: {
        triggerEventId: "$trigger",
        createResponseId: () => "response-media-only",
        onAcceptedPart,
        onAbandoned: vi.fn(),
      },
    });

    expect(sendMessageMatrixMock).toHaveBeenCalledOnce();
    expect(
      (sendOptions(0).extraContent as Record<string, unknown>)[MATRIX_OPENCLAW_PREVIEW_KEY],
    ).toMatchObject({
      state: "final",
      responseId: "response-media-only",
      partIndex: 0,
      partCount: 1,
    });
    expect(onAcceptedPart).toHaveBeenCalledOnce();
  });

  it("does not retry an accepted final when its local observer rejects", async () => {
    const redactEvent = vi.fn();
    await expect(
      deliverMatrixReplies({
        cfg,
        replies: [{ text: "accepted exactly once" }],
        roomId: "room:enhanced",
        client: { redactEvent } as unknown as MatrixClient,
        runtime: runtimeEnv,
        textLimit: 4000,
        replyToMode: "off",
        enhancedFinalProtocol: {
          triggerEventId: "$trigger",
          onAcceptedPart: vi.fn(async () => {
            throw new Error("journal unavailable");
          }),
          onAbandoned: vi.fn(),
        },
      }),
    ).resolves.toMatchObject({ visibleReplySent: true, content: "accepted exactly once" });
    expect(sendMessageMatrixMock).toHaveBeenCalledOnce();
    expect(redactEvent).not.toHaveBeenCalled();
  });
});
