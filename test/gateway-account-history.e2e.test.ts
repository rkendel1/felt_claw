import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { expect, test } from "vitest";
import {
  startQaMockOpenAiServer,
  type MockOpenAiRequestSnapshot,
} from "../extensions/qa-lab/api.js";
import { listConversations } from "../src/config/sessions/conversation-registry.js";
import { connectGatewayClient, disconnectGatewayClient } from "../src/gateway/test-helpers.e2e.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";

test("routes account-scoped history through Gateway prompts and model-backed compaction", async () => {
  const model = await startQaMockOpenAiServer({ modelRefs: ["history-proof/history-proof"] });
  const replies: string[] = [];
  let poll: ServerResponse | undefined;
  const respond = (response: ServerResponse, result: unknown) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, result }));
  };
  const transport = createServer((request, response) => {
    void (async () => {
      const method = request.url?.split("/").at(-1);
      if (method === "getUpdates") {
        poll = response;
        response.on("close", () => {
          if (poll === response) poll = undefined;
        });
        return;
      }
      if (method === "getMe") {
        respond(response, {
          id: 424242,
          is_bot: true,
          first_name: "History",
          username: "history_proof_bot",
        });
        return;
      }
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = raw ? (JSON.parse(raw) as { text?: string; chat_id?: number }) : {};
      if (method === "sendMessage") {
        replies.push(body.text ?? "");
        respond(response, {
          message_id: replies.length + 100,
          date: Math.floor(Date.now() / 1000),
          chat: { id: body.chat_id, type: "private" },
          text: body.text,
        });
        return;
      }
      respond(response, true);
    })().catch((error: unknown) => {
      response.writeHead(500).end(String(error));
    });
  });
  await new Promise<void>((resolve) => transport.listen(0, "127.0.0.1", resolve));
  const address = transport.address();
  if (!address || typeof address === "string") throw new Error("Telegram fixture did not bind");
  const instance = await createOpenClawTestInstance({
    name: "account-history",
    config: {
      plugins: { slots: { memory: "none" } },
      agents: {
        defaults: {
          heartbeat: { every: "0m" },
          model: { primary: "history-proof/history-proof" },
          models: { "history-proof/history-proof": { agentRuntime: { id: "openclaw" } } },
          skipBootstrap: true,
          skills: [],
          compaction: {
            mode: "default",
            keepRecentTokens: 1,
            recentTurnsPreserve: 0,
            memoryFlush: { enabled: false },
          },
        },
      },
      tools: { profile: "minimal" },
      messages: { visibleReplies: "automatic" },
      session: { dmScope: "per-channel-peer", identityLinks: { "direct:peer": ["telegram:123"] } },
      channels: {
        telegram: {
          enabled: true,
          defaultAccount: "direct",
          apiRoot: `http://127.0.0.1:${address.port}`,
          dmHistoryLimit: 20,
          commands: { native: false, nativeSkills: false },
          streaming: { mode: "off" },
          accounts: {
            direct: {
              botToken: "424242:TEST_TOKEN_PLACEHOLDER_FOR_LOCAL_GATEWAY",
              dmPolicy: "allowlist",
              allowFrom: ["123"],
              dmHistoryLimit: 10,
              // Telegram's channel context uses the native ID; the embedded
              // transcript historically uses the linked session peer.
              dms: {
                "123": { historyLimit: 2 },
                "direct:peer": { historyLimit: 2 },
                peer: { historyLimit: 6 },
              },
            },
          },
        },
      },
      models: {
        mode: "replace",
        providers: {
          "history-proof": {
            baseUrl: `${model.baseUrl}/v1`,
            apiKey: "test-token-placeholder",
            api: "openai-responses",
            request: { allowPrivateNetwork: true },
            models: [
              {
                id: "history-proof",
                name: "History proof",
                api: "openai-responses",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 4096,
              },
            ],
          },
        },
      },
    },
    env: {
      OPENCLAW_SKIP_CHANNELS: undefined,
      OPENCLAW_SKIP_PROVIDERS: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      TELEGRAM_BOT_TOKEN: undefined,
    },
  });
  let client: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
  try {
    await instance.startGateway();
    const sendTurn = async (turn: number) => {
      await expect.poll(() => Boolean(poll), { timeout: 30000 }).toBe(true);
      const currentPoll = poll!;
      poll = undefined;
      respond(currentPoll, [
        {
          update_id: turn,
          message: {
            message_id: turn,
            date: Math.floor(Date.now() / 1000),
            from: { id: 123, is_bot: false, first_name: "Fixture" },
            chat: { id: 123, type: "private", first_name: "Fixture" },
            text: `HISTORY_TURN_${turn}. Reply exactly: ACK_${turn}`,
          },
        },
      ]);
      await expect
        .poll(() => replies.some((reply) => reply.includes(`ACK_${turn}`)), { timeout: 30000 })
        .toBe(true);
    };
    for (let turn = 1; turn <= 6; turn++) await sendTurn(turn);
    const requests = async () =>
      (await fetch(`${model.baseUrl}/debug/requests`).then((response) =>
        response.json(),
      )) as MockOpenAiRequestSnapshot[];
    const prompt = (await requests()).findLast(
      (request) => request.requestKind === "agent-initial",
    )!;
    expect(prompt.allInputText).toContain("HISTORY_TURN_6");
    expect(prompt.allInputText).not.toContain("HISTORY_TURN_1");
    expect(prompt.allInputText).not.toContain("HISTORY_TURN_2");
    client = await connectGatewayClient({
      url: instance.url,
      token: instance.gatewayToken,
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
    });
    const key = "agent:main:telegram:direct:direct:peer";
    const listed = await client.request<{ sessions: Array<{ key: string; sessionId: string }> }>(
      "sessions.list",
      { limit: 20 },
    );
    const session = listed.sessions.find((entry) => entry.key === key);
    expect(session).toBeDefined();
    const conversation = listConversations({
      agentId: "main",
      storePath: path.join(instance.state.agentDir("main"), "openclaw-agent.sqlite"),
    }).find(
      (entry) =>
        entry.sessionKey === key &&
        entry.sessionId === session!.sessionId &&
        entry.role === "primary",
    );
    expect(conversation).toMatchObject({
      accountId: "direct",
      kind: "direct",
      routeContext: { peerId: "123" },
    });
    const compacted = await client.request<{
      ok: boolean;
      compacted: boolean;
      result?: { summary: string };
    }>("sessions.compact", { key }, { timeoutMs: 60000 });
    expect(compacted).toMatchObject({ ok: true, compacted: true });
    const summary = (await requests()).filter(
      (request) => request.requestKind === "compaction-summary",
    );
    expect(summary.length).toBeGreaterThan(0);
    const summaryInput = summary.map((request) => request.allInputText).join("\n");
    expect(summaryInput).toContain("HISTORY_TURN_5");
    // Compaction preserves older durable context, rather than treating a prompt
    // window as deletion. Its saved summary survives subsequent history cuts.
    expect(summaryInput).toContain("HISTORY_TURN_1");
    expect(summaryInput).toContain("HISTORY_TURN_4");
    expect(compacted.result?.summary).toBeTruthy();
    for (let turn = 7; turn <= 12; turn++) await sendTurn(turn);
    const afterCompaction = (await requests()).findLast(
      (request) => request.requestKind === "agent-initial",
    )!;
    expect(afterCompaction.allInputText).toContain(compacted.result!.summary);
    expect(afterCompaction.allInputText).toContain("HISTORY_TURN_12");
    expect(afterCompaction.allInputText).not.toContain("HISTORY_TURN_7.");
    expect(afterCompaction.allInputText).not.toContain("HISTORY_TURN_8.");
  } catch (error) {
    throw new Error(`${String(error)}\n${instance.logs()}`, { cause: error });
  } finally {
    if (client) await disconnectGatewayClient(client);
    await instance.cleanup();
    await model.stop();
    transport.closeAllConnections();
    await new Promise<void>((resolve) => transport.close(() => resolve()));
  }
}, 180000);
