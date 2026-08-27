import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { generateConversationLabel } from "../auto-reply/reply/conversation-label-generator.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";

it("keeps private reasoning out of a title over the selected authenticated transport", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "openclaw-title-proof-"));
  const rawTitle = "Invoice follow-up<think>internal notes";
  let capturedRequest: Record<string, unknown> | undefined;
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      capturedRequest = {
        authorization: request.headers.authorization,
        model: body.model,
        path: request.url,
        stream: body.stream,
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({
          id: "chatcmpl-title-proof",
          object: "chat.completion.chunk",
          created: 0,
          model: "title-model",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: rawTitle },
              finish_reason: "stop",
            },
          ],
        })}\n\ndata: [DONE]\n\n`,
      );
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("title proof provider did not bind");
    }
    const modelRef = "title-proof/title-model";
    const cfg = {
      plugins: { enabled: false },
      agents: {
        defaults: {
          workspace: path.join(root, "workspace"),
          skipBootstrap: true,
        },
      },
      models: {
        mode: "replace",
        providers: {
          "title-proof": {
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            apiKey: "test-key",
            api: "openai-completions",
            request: { allowPrivateNetwork: true },
            models: [
              {
                id: "title-model",
                name: "title-model",
                api: "openai-completions",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 16_000,
                maxTokens: 4_096,
              },
            ],
          },
        },
      },
    } satisfies OpenClawConfig;
    await expect(
      generateConversationLabel({
        userMessage: "Help me follow up on the invoice.",
        prompt: "Return a concise title.",
        cfg,
        agentId: "main",
        agentDir: path.join(root, "agent"),
        modelRef,
        timeoutMs: 5_000,
      }),
    ).resolves.toBe("Invoice follow-up");

    expect(capturedRequest).toEqual({
      authorization: "Bearer test-key",
      model: "title-model",
      path: "/v1/chat/completions",
      stream: true,
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    rmSync(root, { recursive: true, force: true });
  }
});
