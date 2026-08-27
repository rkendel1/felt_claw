import { describe, expect, it } from "vitest";
import type { Context, Model } from "../types.js";
import { buildOpenAIResponsesParams } from "./openai-responses-params-internal.js";

const context = {
  messages: [{ role: "user", content: "hello", timestamp: 0 }],
} satisfies Context;

const model = {
  id: "gpt-5.5",
  name: "GPT-5.5",
  api: "openai-responses",
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
} satisfies Model<"openai-responses">;

describe("buildOpenAIResponsesParams reasoning summary", () => {
  it("preserves null reasoning summary with explicit effort", () => {
    const params = buildOpenAIResponsesParams(model, context, {
      reasoningEffort: "medium",
      reasoningSummary: null,
    });

    expect(params.reasoning).toMatchObject({ effort: "medium", summary: null });
  });

  it("preserves null reasoning summary without explicit effort", () => {
    const params = buildOpenAIResponsesParams(model, context, {
      reasoningSummary: null,
    });

    // gpt-5.5 omitted-effort default is high (native Codex defaults medium).
    expect(params.reasoning).toMatchObject({ effort: "high", summary: null });
  });

  it("defaults omitted reasoning summary to auto", () => {
    const params = buildOpenAIResponsesParams(model, context, {
      reasoningEffort: "medium",
    });

    expect(params.reasoning).toMatchObject({ effort: "medium", summary: "auto" });
  });
});
