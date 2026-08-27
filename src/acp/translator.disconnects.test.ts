/** Tests disconnect reconciliation terminal-reply recovery and settlement. */
import { createInMemorySessionStore } from "@openclaw/acp-core/session";
import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "../gateway/client.js";
import { createInMemoryAcpEventLedger } from "./event-ledger.js";
import { AcpGatewayAgent } from "./translator.js";
import { createChatEvent, promptAgent } from "./translator.prompt-harness.test-support.js";
import { createAcpConnection, createAcpGateway } from "./translator.test-helpers.js";

describe("acp translator disconnect reconciliation", () => {
  it("recovers the terminal reply when the sticky timeout result carries reply evidence", async () => {
    const sessionId = "session-1";
    const sessionKey = "agent:main:main";
    const sessionStore = createInMemorySessionStore();
    sessionStore.createSession({ sessionId, sessionKey, cwd: "/tmp" });
    const eventLedger = createInMemoryAcpEventLedger();
    await eventLedger.startSession({ sessionId, sessionKey, cwd: "/tmp", complete: true });
    const connection = createAcpConnection();
    const sessionUpdate = connection["__sessionUpdateMock"];
    let runId: string | undefined;
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "chat.send") {
        runId = params?.idempotencyKey as string | undefined;
        return {};
      }
      if (method === "agent.wait") {
        // Gateway sticky timeout keeps terminal reply evidence merged from the
        // completed lifecycle (agent-wait-dedupe contract).
        return {
          status: "timeout",
          timeoutPhase: "provider",
          terminalReply: { disposition: "visible", text: "final answer" },
        };
      }
      return {};
    }) as GatewayClient["request"];
    const agent = new AcpGatewayAgent(connection, createAcpGateway(request), {
      eventLedger,
      sessionStore,
    });
    const promptPromise = promptAgent(agent, sessionId);

    await vi.waitFor(() => {
      expect(runId).toBeTypeOf("string");
    });

    agent.handleGatewayDisconnect("1006: connection lost");
    agent.handleGatewayReconnect();

    await expect(promptPromise).resolves.toEqual({ stopReason: "end_turn" });
    expect(sessionUpdate).toHaveBeenCalledWith({
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "final answer" },
      },
    });
    const replay = await eventLedger.readReplay({ sessionId, sessionKey });
    expect(
      replay.events.some(
        (event) =>
          event.update.sessionUpdate === "agent_message_chunk" &&
          event.update.content.type === "text" &&
          event.update.content.text === "final answer",
      ),
    ).toBe(true);
  });

  it("replays only the terminal suffix when a prefix already streamed before the disconnect", async () => {
    const sessionId = "session-1";
    const sessionKey = "agent:main:main";
    const sessionStore = createInMemorySessionStore();
    sessionStore.createSession({ sessionId, sessionKey, cwd: "/tmp" });
    const eventLedger = createInMemoryAcpEventLedger();
    await eventLedger.startSession({ sessionId, sessionKey, cwd: "/tmp", complete: true });
    const connection = createAcpConnection();
    const sessionUpdate = connection["__sessionUpdateMock"];
    let runId: string | undefined;
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "chat.send") {
        runId = params?.idempotencyKey as string | undefined;
        return {};
      }
      if (method === "agent.wait") {
        return {
          status: "ok",
          terminalReply: { disposition: "visible", text: "final answer" },
        };
      }
      return {};
    }) as GatewayClient["request"];
    const agent = new AcpGatewayAgent(connection, createAcpGateway(request), {
      eventLedger,
      sessionStore,
    });
    const promptPromise = promptAgent(agent, sessionId);

    await vi.waitFor(() => {
      expect(runId).toBeTypeOf("string");
    });
    await agent.handleGatewayEvent(
      createChatEvent({
        runId,
        sessionKey,
        seq: 1,
        state: "delta",
        message: { content: [{ type: "text", text: "final" }] },
      }),
    );

    agent.handleGatewayDisconnect("1006: connection lost");
    agent.handleGatewayReconnect();

    await expect(promptPromise).resolves.toEqual({ stopReason: "end_turn" });
    expect(sessionUpdate).toHaveBeenCalledWith({
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: " answer" },
      },
    });
    expect(sessionUpdate).not.toHaveBeenCalledWith({
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "final answer" },
      },
    });
    const replay = await eventLedger.readReplay({ sessionId, sessionKey });
    expect(
      replay.events.some(
        (event) =>
          event.update.sessionUpdate === "agent_message_chunk" &&
          event.update.content.type === "text" &&
          event.update.content.text === " answer",
      ),
    ).toBe(true);
  });

  it("settles the prompt when recovered update delivery fails", async () => {
    const sessionId = "session-1";
    const sessionKey = "agent:main:main";
    const sessionStore = createInMemorySessionStore();
    sessionStore.createSession({ sessionId, sessionKey, cwd: "/tmp" });
    const eventLedger = createInMemoryAcpEventLedger();
    await eventLedger.startSession({ sessionId, sessionKey, cwd: "/tmp", complete: true });
    const connection = createAcpConnection();
    connection.sessionUpdate = vi.fn(async () => {
      throw new Error("client gone");
    }) as typeof connection.sessionUpdate;
    const request = vi.fn(async (method: string) => {
      if (method === "chat.send") {
        return {};
      }
      if (method === "agent.wait") {
        return {
          status: "ok",
          terminalReply: { disposition: "visible", text: "final answer" },
        };
      }
      return {};
    }) as GatewayClient["request"];
    const agent = new AcpGatewayAgent(connection, createAcpGateway(request), {
      eventLedger,
      sessionStore,
    });
    const promptPromise = promptAgent(agent, sessionId);

    await vi.waitFor(() => {
      expect(request).toHaveBeenCalledWith("chat.send", expect.objectContaining({ sessionKey }), {
        timeoutMs: null,
      });
    });

    agent.handleGatewayDisconnect("1006: connection lost");
    agent.handleGatewayReconnect();

    await expect(promptPromise).resolves.toEqual({ stopReason: "end_turn" });
    const replay = await eventLedger.readReplay({ sessionId, sessionKey });
    expect(
      replay.events.some(
        (event) =>
          event.update.sessionUpdate === "agent_message_chunk" &&
          event.update.content.type === "text" &&
          event.update.content.text === "final answer",
      ),
    ).toBe(true);
  });

  it("emits the recovered suffix only once when a late final event races recovery", async () => {
    const sessionId = "session-1";
    const sessionKey = "agent:main:main";
    const sessionStore = createInMemorySessionStore();
    sessionStore.createSession({ sessionId, sessionKey, cwd: "/tmp" });
    const eventLedger = createInMemoryAcpEventLedger();
    await eventLedger.startSession({ sessionId, sessionKey, cwd: "/tmp", complete: true });
    const connection = createAcpConnection();
    const sessionUpdate = connection["__sessionUpdateMock"];
    // Recovered chunks are delivered with waitForDelivery: false, so the
    // awaitable recovery window is the ledger recording. Hold it open, then
    // race a late final event carrying the same full snapshot.
    let releaseRecovered!: () => void;
    const recoveredRecording = new Promise<void>((resolve) => {
      releaseRecovered = resolve;
    });
    const originalRecordUpdate = eventLedger.recordUpdate.bind(eventLedger);
    eventLedger.recordUpdate = (async (recordParams) => {
      const update = recordParams.update;
      if (
        update.sessionUpdate === "agent_message_chunk" &&
        update.content.type === "text" &&
        update.content.text === " answer"
      ) {
        await recoveredRecording;
      }
      return originalRecordUpdate(recordParams);
    }) as typeof eventLedger.recordUpdate;
    let runId: string | undefined;
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "chat.send") {
        runId = params?.idempotencyKey as string | undefined;
        return {};
      }
      if (method === "agent.wait") {
        return {
          status: "ok",
          terminalReply: { disposition: "visible", text: "final answer" },
        };
      }
      return {};
    }) as GatewayClient["request"];
    const agent = new AcpGatewayAgent(connection, createAcpGateway(request), {
      eventLedger,
      sessionStore,
    });
    const promptPromise = promptAgent(agent, sessionId);

    await vi.waitFor(() => {
      expect(runId).toBeTypeOf("string");
    });
    await agent.handleGatewayEvent(
      createChatEvent({
        runId,
        sessionKey,
        seq: 1,
        state: "delta",
        message: { content: [{ type: "text", text: "final" }] },
      }),
    );

    agent.handleGatewayDisconnect("1006: connection lost");
    agent.handleGatewayReconnect();

    await vi.waitFor(() => {
      expect(sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: " answer" },
          },
        }),
      );
    });
    const lateEvent = agent.handleGatewayEvent(
      createChatEvent({
        runId,
        sessionKey,
        seq: 2,
        state: "final",
        message: { content: [{ type: "text", text: "final answer" }] },
      }),
    );
    const settled = expect(promptPromise).resolves.toEqual({ stopReason: "end_turn" });
    releaseRecovered();
    await lateEvent;
    await settled;

    const suffixCalls = sessionUpdate.mock.calls.filter(
      ([notification]) =>
        notification.update.sessionUpdate === "agent_message_chunk" &&
        notification.update.content.type === "text" &&
        notification.update.content.text === " answer",
    );
    expect(suffixCalls).toHaveLength(1);
  });

  it("rejects the prompt when a late error event races recovered error delivery", async () => {
    const sessionId = "session-1";
    const sessionKey = "agent:main:main";
    const sessionStore = createInMemorySessionStore();
    sessionStore.createSession({ sessionId, sessionKey, cwd: "/tmp" });
    const eventLedger = createInMemoryAcpEventLedger();
    await eventLedger.startSession({ sessionId, sessionKey, cwd: "/tmp", complete: true });
    const connection = createAcpConnection();
    const sessionUpdate = connection["__sessionUpdateMock"];
    let releaseRecovered!: () => void;
    const recoveredRecording = new Promise<void>((resolve) => {
      releaseRecovered = resolve;
    });
    const originalRecordUpdate = eventLedger.recordUpdate.bind(eventLedger);
    eventLedger.recordUpdate = (async (recordParams) => {
      const update = recordParams.update;
      if (
        update.sessionUpdate === "agent_message_chunk" &&
        update.content.type === "text" &&
        update.content.text === "[OpenClaw interruption] boom"
      ) {
        await recoveredRecording;
      }
      return originalRecordUpdate(recordParams);
    }) as typeof eventLedger.recordUpdate;
    let runId: string | undefined;
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "chat.send") {
        runId = params?.idempotencyKey as string | undefined;
        return {};
      }
      if (method === "agent.wait") {
        return { status: "error", error: "boom" };
      }
      return {};
    }) as GatewayClient["request"];
    const agent = new AcpGatewayAgent(connection, createAcpGateway(request), {
      eventLedger,
      sessionStore,
    });
    const promptPromise = promptAgent(agent, sessionId);
    promptPromise.catch(() => {});

    await vi.waitFor(() => {
      expect(runId).toBeTypeOf("string");
    });

    agent.handleGatewayDisconnect("1006: connection lost");
    agent.handleGatewayReconnect();

    await vi.waitFor(() => {
      expect(sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "[OpenClaw interruption] boom" },
          },
        }),
      );
    });
    const lateEvent = agent.handleGatewayEvent(
      createChatEvent({ runId, sessionKey, seq: 1, state: "error", errorKind: "model" }),
    );
    const settled = expect(promptPromise).rejects.toThrow("boom");
    releaseRecovered();
    await lateEvent;
    await settled;
  });

  it("recovers the terminal reply before rejecting when an error result carries reply evidence", async () => {
    const sessionId = "session-1";
    const sessionKey = "agent:main:main";
    const sessionStore = createInMemorySessionStore();
    sessionStore.createSession({ sessionId, sessionKey, cwd: "/tmp" });
    const eventLedger = createInMemoryAcpEventLedger();
    await eventLedger.startSession({ sessionId, sessionKey, cwd: "/tmp", complete: true });
    const connection = createAcpConnection();
    const sessionUpdate = connection["__sessionUpdateMock"];
    let runId: string | undefined;
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "chat.send") {
        runId = params?.idempotencyKey as string | undefined;
        return {};
      }
      if (method === "agent.wait") {
        // The embedded runner derives the error status from meta.error while
        // independently deriving terminalReply from the final visible text, so
        // an error result can still carry the run's visible reply.
        return {
          status: "error",
          error: "boom",
          terminalReply: { disposition: "visible", text: "final answer" },
        };
      }
      return {};
    }) as GatewayClient["request"];
    const agent = new AcpGatewayAgent(connection, createAcpGateway(request), {
      eventLedger,
      sessionStore,
    });
    const promptPromise = promptAgent(agent, sessionId);
    promptPromise.catch(() => {});

    await vi.waitFor(() => {
      expect(runId).toBeTypeOf("string");
    });

    agent.handleGatewayDisconnect("1006: connection lost");
    agent.handleGatewayReconnect();

    await expect(promptPromise).rejects.toThrow("boom");
    const chunkTexts = sessionUpdate.mock.calls
      .map(([notification]) => notification.update)
      .filter(
        (update) =>
          update.sessionUpdate === "agent_message_chunk" && update.content.type === "text",
      )
      .map((update) => update.content.text);
    // The recovered reply lands before the interruption notice and rejection.
    expect(chunkTexts).toContain("final answer");
    expect(chunkTexts.indexOf("final answer")).toBeLessThan(
      chunkTexts.indexOf("[OpenClaw interruption] boom"),
    );
    const replay = await eventLedger.readReplay({ sessionId, sessionKey });
    expect(
      replay.events.some(
        (event) =>
          event.update.sessionUpdate === "agent_message_chunk" &&
          event.update.content.type === "text" &&
          event.update.content.text === "final answer",
      ),
    ).toBe(true);
  });

  it("recovers only the missing suffix before rejecting when an error result extends the streamed prefix", async () => {
    const sessionId = "session-1";
    const sessionKey = "agent:main:main";
    const sessionStore = createInMemorySessionStore();
    sessionStore.createSession({ sessionId, sessionKey, cwd: "/tmp" });
    const eventLedger = createInMemoryAcpEventLedger();
    await eventLedger.startSession({ sessionId, sessionKey, cwd: "/tmp", complete: true });
    const connection = createAcpConnection();
    const sessionUpdate = connection["__sessionUpdateMock"];
    let runId: string | undefined;
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "chat.send") {
        runId = params?.idempotencyKey as string | undefined;
        return {};
      }
      if (method === "agent.wait") {
        return {
          status: "error",
          error: "boom",
          terminalReply: { disposition: "visible", text: "final answer" },
        };
      }
      return {};
    }) as GatewayClient["request"];
    const agent = new AcpGatewayAgent(connection, createAcpGateway(request), {
      eventLedger,
      sessionStore,
    });
    const promptPromise = promptAgent(agent, sessionId);
    promptPromise.catch(() => {});

    await vi.waitFor(() => {
      expect(runId).toBeTypeOf("string");
    });
    await agent.handleGatewayEvent(
      createChatEvent({
        runId,
        sessionKey,
        seq: 1,
        state: "delta",
        message: { content: [{ type: "text", text: "final" }] },
      }),
    );

    agent.handleGatewayDisconnect("1006: connection lost");
    agent.handleGatewayReconnect();

    await expect(promptPromise).rejects.toThrow("boom");
    expect(sessionUpdate).toHaveBeenCalledWith({
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: " answer" },
      },
    });
    expect(sessionUpdate).not.toHaveBeenCalledWith({
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "final answer" },
      },
    });
  });

  it("recovers the suffix when the streamed prefix carries leading whitespace", async () => {
    const sessionId = "session-1";
    const sessionKey = "agent:main:main";
    const sessionStore = createInMemorySessionStore();
    sessionStore.createSession({ sessionId, sessionKey, cwd: "/tmp" });
    const eventLedger = createInMemoryAcpEventLedger();
    await eventLedger.startSession({ sessionId, sessionKey, cwd: "/tmp", complete: true });
    const connection = createAcpConnection();
    const sessionUpdate = connection["__sessionUpdateMock"];
    let runId: string | undefined;
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "chat.send") {
        runId = params?.idempotencyKey as string | undefined;
        return {};
      }
      if (method === "agent.wait") {
        return {
          status: "ok",
          terminalReply: { disposition: "visible", text: "final answer" },
        };
      }
      return {};
    }) as GatewayClient["request"];
    const agent = new AcpGatewayAgent(connection, createAcpGateway(request), {
      eventLedger,
      sessionStore,
    });
    const promptPromise = promptAgent(agent, sessionId);

    await vi.waitFor(() => {
      expect(runId).toBeTypeOf("string");
    });
    // Streaming preserves leading whitespace while the terminal reply producer
    // trims it; the suffix must still be recovered from the trimmed prefix.
    await agent.handleGatewayEvent(
      createChatEvent({
        runId,
        sessionKey,
        seq: 1,
        state: "delta",
        message: { content: [{ type: "text", text: " final" }] },
      }),
    );

    agent.handleGatewayDisconnect("1006: connection lost");
    agent.handleGatewayReconnect();

    await expect(promptPromise).resolves.toEqual({ stopReason: "end_turn" });
    expect(sessionUpdate).toHaveBeenCalledWith({
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: " answer" },
      },
    });
  });
});
