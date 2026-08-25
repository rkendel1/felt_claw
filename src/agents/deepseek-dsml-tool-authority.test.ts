import { createServer, type Server } from "node:http";
/**
 * Authority-chain coverage for DeepSeek DSML tool calls recovered from assistant text.
 *
 * Recovery turns provider *text* into an executable tool call, so the boundary that
 * matters is not "was a toolCall emitted" but "did a real handler run". These tests
 * drive real SSE bytes over a loopback socket through the real completions transport
 * and the real agent loop, and assert on handler invocation: a well-formed doubled-bar
 * call reaches final tool I/O, and the nearest malformed variant never does.
 */
import { createOpenAICompletionsTransportStreamFn } from "@openclaw/ai/transports";
import { runAgentLoop, type StreamFn } from "openclaw/plugin-sdk/agent-core";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AnyAgentTool } from "./agent-tools.types.js";

const DEEPSEEK_MODEL = {
  id: "deepseek-v4-flash",
  name: "DeepSeek V4 Flash",
  api: "openai-completions" as const,
  provider: "deepseek",
  baseUrl: "",
  reasoning: false,
  input: ["text"] as const,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4_096,
  compat: { thinkingFormat: "deepseek" as const },
};

function completionsChunk(content: string, finishReason: string | null) {
  return {
    id: "chatcmpl-authority",
    object: "chat.completion.chunk",
    created: 0,
    model: DEEPSEEK_MODEL.id,
    choices: [{ index: 0, delta: { content }, finish_reason: finishReason }],
  };
}

/**
 * Serves the DSML payload on the first turn and a plain terminal reply afterwards so
 * the agent loop settles once the tool result is submitted.
 */
function startDsmlServer(payload: string): Promise<{ server: Server; baseUrl: string }> {
  let turn = 0;
  const server = createServer((req, res) => {
    turn += 1;
    const body = turn === 1 ? payload : "done";
    req.resume();
    req.on("end", () => {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify(completionsChunk(body, "stop"))}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Missing loopback server address");
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${address.port}/v1` });
    });
  });
}

let activeServer: Server | undefined;

afterEach(async () => {
  if (activeServer) {
    const server = activeServer;
    activeServer = undefined;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

async function runRecoveredDsmlTurn(payload: string) {
  const { server, baseUrl } = await startDsmlServer(payload);
  activeServer = server;

  // A real handler standing in for final tool I/O; the spy is the authority assertion.
  const execute = vi.fn(async (_toolCallId: string, args: { path: string }) => {
    void args;
    return { content: [{ type: "text" as const, text: "read ok" }] };
  });
  const readTool = {
    name: "read",
    label: "read",
    description: "Read a file",
    parameters: Type.Object({ path: Type.String() }),
    execute,
  } as unknown as AnyAgentTool;

  await runAgentLoop(
    [{ role: "user", content: "read the file", timestamp: Date.now() }],
    { systemPrompt: "test", messages: [], tools: [readTool] },
    {
      model: { ...DEEPSEEK_MODEL, baseUrl },
      convertToLlm: (agentMessages: unknown[]) => agentMessages as never,
      getApiKey: async () => "test-key",
    } as never,
    () => {},
    undefined,
    createOpenAICompletionsTransportStreamFn() as unknown as StreamFn,
  );

  return execute;
}

describe("recovered DeepSeek DSML tool authority", () => {
  it("runs the real tool handler for a well-formed doubled-bar call", async () => {
    const execute = await runRecoveredDsmlTurn(
      '<｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="read">{"path":"/tmp/authorized.md"}</｜｜DSML｜｜invoke></｜｜DSML｜｜tool_calls>',
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[1]).toMatchObject({ path: "/tmp/authorized.md" });
  });

  it("never reaches the handler when the invoke close delimiter differs from its open", async () => {
    const execute = await runRecoveredDsmlTurn(
      '<｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="read">{"path":"/tmp/mismatched.md"}</｜DSML｜invoke></｜｜DSML｜｜tool_calls>',
    );

    expect(execute).not.toHaveBeenCalled();
  });

  it("never reaches the handler for a mixed-width delimiter the scanner cannot frame", async () => {
    // Forward guard rather than a regression proof: no state of this branch lets a
    // mixed pair through, because the scanner's token list has always been uniform.
    // It locks the two stages together — if the scanner ever framed mixed input while
    // the parser accepted it, this would start executing a handler.
    const execute = await runRecoveredDsmlTurn(
      '<|｜DSML|｜tool_calls><|｜DSML|｜invoke name="read">{"path":"/tmp/mixed.md"}</|｜DSML|｜invoke></|｜DSML|｜tool_calls>',
    );

    expect(execute).not.toHaveBeenCalled();
  });
});
