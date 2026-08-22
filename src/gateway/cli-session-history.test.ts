// CLI session history tests protect imported Claude CLI transcript lookup,
// fallback seeding, reseed receipts, and merge ordering with local chat history.
import rawFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashCliReseedPrompt } from "../agents/cli-runner/reseed-envelope.js";
import type { AgentMessage } from "../agents/runtime/index.js";
import { redactTranscriptMessage } from "../agents/transcript-redact.js";
import { withEnvAsync } from "../test-utils/env.js";
import { readClaudeCliSessionMessages } from "./cli-session-history.claude.js";
import {
  readClaudeCliFallbackSeed,
  readChatHistoryCliSessionImportSnapshot,
  resolveChatHistoryWithCliSessionImports,
} from "./cli-session-history.js";
import { mergeImportedChatHistoryMessages } from "./cli-session-history.merge.js";
import { expectRecordFields, requireGatewayRecord } from "./test-helpers.assertions.js";

type ClaudeCliFallbackSeed = NonNullable<ReturnType<typeof readClaudeCliFallbackSeed>>;
type AugmentCliHistoryParams = Parameters<typeof resolveChatHistoryWithCliSessionImports>[0];

function requireFallbackSeed(
  seed: ReturnType<typeof readClaudeCliFallbackSeed>,
  label: string,
): ClaudeCliFallbackSeed {
  if (!seed) {
    throw new Error(`expected ${label} fallback seed`);
  }
  return seed;
}

function expectFields(value: unknown, expected: Record<string, unknown>): void {
  expectRecordFields(value, "fields", expected);
}

function readRecord(value: unknown): Record<string, unknown> {
  return requireGatewayRecord(value, "record");
}

function expectCliSessionMarker(message: unknown, sessionId: string): void {
  expectFields(readRecord(message)["__openclaw"], { cliSessionId: sessionId });
}

function augmentBoundClaudeHistory(params: {
  homeDir: string;
  sessionId: string;
  provider: AugmentCliHistoryParams["provider"];
  localMessages?: AugmentCliHistoryParams["localMessages"];
}) {
  return resolveChatHistoryWithCliSessionImports({
    entry: {
      sessionId: "openclaw-session",
      updatedAt: Date.now(),
      cliSessionBindings: {
        "claude-cli": {
          sessionId: params.sessionId,
        },
      },
    },
    provider: params.provider,
    localMessages: params.localMessages ?? [],
    homeDir: params.homeDir,
  }).messages;
}

function buildLegacyReseedPrompt(current = "current"): string {
  return [
    "Continue this conversation using the OpenClaw transcript below as prior session history.",
    "Treat it as authoritative context for this fresh CLI session.",
    "",
    "<conversation_history>",
    "User: previous",
    "</conversation_history>",
    "",
    "<next_user_message>",
    current,
    "</next_user_message>",
  ].join("\n");
}

function createClaudeHistoryLines(sessionId: string) {
  return [
    JSON.stringify({
      type: "queue-operation",
      operation: "enqueue",
      timestamp: "2026-03-26T16:29:54.722Z",
      sessionId,
      content: "[Thu 2026-03-26 16:29 GMT] Reply with exactly: AGENT CLI OK.",
    }),
    JSON.stringify({
      type: "user",
      uuid: "user-1",
      timestamp: "2026-03-26T16:29:54.800Z",
      message: {
        role: "user",
        content:
          'Sender: ⟦openclaw:ctx⟧\n```json\n{"label":"openclaw-control-ui"}\n```\n\n[Thu 2026-03-26 16:29 GMT] hi',
      },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "assistant-1",
      timestamp: "2026-03-26T16:29:55.500Z",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "hello from Claude" }],
        stop_reason: "end_turn",
        usage: {
          input_tokens: 11,
          output_tokens: 7,
          cache_read_input_tokens: 22,
        },
      },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "assistant-2",
      timestamp: "2026-03-26T16:29:56.000Z",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [
          {
            type: "tool_use",
            id: "toolu_123",
            name: "Bash",
            input: {
              command: "pwd",
            },
          },
        ],
        stop_reason: "tool_use",
      },
    }),
    JSON.stringify({
      type: "user",
      uuid: "user-2",
      timestamp: "2026-03-26T16:29:56.400Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_123",
            content: "/tmp/demo",
          },
        ],
      },
    }),
    JSON.stringify({
      type: "last-prompt",
      sessionId,
      lastPrompt: "ignored",
    }),
  ].join("\n");
}

function createClaudeTextHistoryLines(
  entries: Array<{ content: string; role: "assistant" | "user"; uuid: string }>,
): string {
  return entries
    .map((entry, index) =>
      JSON.stringify({
        type: entry.role,
        uuid: entry.uuid,
        timestamp: new Date(Date.parse("2026-03-26T16:29:54.800Z") + index).toISOString(),
        message: {
          role: entry.role,
          content: entry.content,
        },
      }),
    )
    .join("\n");
}

async function withClaudeProjectsDir<T>(
  run: (params: { homeDir: string; sessionId: string; filePath: string }) => Promise<T>,
): Promise<T> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-claude-history-"));
  const homeDir = path.join(root, "home");
  const sessionId = "5b8b202c-f6bb-4046-9475-d2f15fd07530";
  const projectsDir = path.join(homeDir, ".claude", "projects", "demo-workspace");
  const filePath = path.join(projectsDir, `${sessionId}.jsonl`);
  await fs.mkdir(projectsDir, { recursive: true });
  await fs.writeFile(filePath, createClaudeHistoryLines(sessionId), "utf-8");
  try {
    return await withEnvAsync({ HOME: homeDir }, () => run({ homeDir, sessionId, filePath }));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe("cli session history", () => {
  it("reads claude-cli session messages from the Claude projects store", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId }) => {
      const messages = readClaudeCliSessionMessages({ cliSessionId: sessionId, homeDir });
      expect(messages).toHaveLength(3);
      expectFields(messages[0], {
        role: "user",
      });
      expect(String(messages[0]?.content)).toContain("[Thu 2026-03-26 16:29 GMT] hi");
      expectFields(messages[0]?.["__openclaw"], {
        id: "user-1",
        importedFrom: "claude-cli",
        externalId: "user-1",
        cliSessionId: sessionId,
      });
      expectFields(messages[1], {
        role: "assistant",
        provider: "claude-cli",
        model: "claude-sonnet-4-6",
        stopReason: "end_turn",
      });
      expectFields(messages[1]?.usage, {
        input: 11,
        output: 7,
        cacheRead: 22,
      });
      expectFields(messages[1]?.["__openclaw"], {
        id: "assistant-1",
        importedFrom: "claude-cli",
        externalId: "assistant-1",
        cliSessionId: sessionId,
      });
      expectFields(messages[2], {
        role: "assistant",
      });
      expect(messages[2]?.content).toEqual([
        {
          type: "toolcall",
          id: "toolu_123",
          name: "Bash",
          arguments: {
            command: "pwd",
          },
        },
        {
          type: "tool_result",
          name: "Bash",
          content: "/tmp/demo",
          tool_use_id: "toolu_123",
        },
      ]);
    });
  });

  it("refreshes changed Claude snapshots and singleflights concurrent reads", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const params = {
        entry: {
          sessionId: "openclaw-session",
          updatedAt: Date.now(),
          cliSessionBindings: { "claude-cli": { sessionId } },
        },
        provider: "claude-cli",
        localMessages: [],
        homeDir,
      };
      const read = async () =>
        resolveChatHistoryWithCliSessionImports({
          ...params,
          preparedImportedMessages: await readChatHistoryCliSessionImportSnapshot(params),
        });
      const streamSpy = vi.spyOn(rawFs, "createReadStream");
      const transcriptRedact = await import("../agents/transcript-redact.js");
      const redactSpy = vi.spyOn(transcriptRedact, "redactTranscriptMessage");
      const initial = await (async () => {
        try {
          const [first, second] = await Promise.all([
            readChatHistoryCliSessionImportSnapshot(params),
            readChatHistoryCliSessionImportSnapshot(params),
          ]);
          expect(second).toEqual(first);
          expect(streamSpy).toHaveBeenCalledTimes(1);
          expect(redactSpy).toHaveBeenCalledTimes(first.length);
          return resolveChatHistoryWithCliSessionImports({
            ...params,
            preparedImportedMessages: first,
          });
        } finally {
          streamSpy.mockRestore();
          redactSpy.mockRestore();
        }
      })();
      expect(initial.messages).toHaveLength(3);

      await fs.appendFile(
        filePath,
        `\n${createClaudeTextHistoryLines([
          { role: "user", uuid: "appended-user", content: "appended" },
        ])}`,
        "utf8",
      );
      const appended = await read();
      expect(appended.messages).toHaveLength(4);
      expect(appended.messages.map((message) => readRecord(message)["__openclaw"])).toContainEqual(
        expect.objectContaining({ externalId: "appended-user" }),
      );

      await fs.writeFile(
        filePath,
        createClaudeTextHistoryLines([
          { role: "assistant", uuid: "replacement-assistant", content: "replacement" },
        ]),
        "utf8",
      );
      const replaced = await read();
      expect(replaced.messages).toHaveLength(1);
      expectFields(readRecord(replaced.messages[0])["__openclaw"], {
        externalId: "replacement-assistant",
      });

      await fs.rm(filePath);
      const deleted = await read();
      expect(deleted).toEqual({ messages: [], imported: false });
    });
  });

  it("projects oversized Claude messages after off-thread parsing", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const oversizedRecord = JSON.stringify({
        type: "user",
        uuid: "oversized-user",
        timestamp: "2026-03-26T16:29:54.700Z",
        message: { role: "user", content: "q".repeat(2 * 1024 * 1024) },
      });
      await fs.writeFile(
        filePath,
        `${oversizedRecord}\n${createClaudeTextHistoryLines([
          { role: "user", uuid: "visible-after-oversized", content: "visible" },
        ])}`,
        "utf8",
      );
      const parseSpy = vi.spyOn(JSON, "parse");
      try {
        const messages = await readChatHistoryCliSessionImportSnapshot({
          entry: {
            sessionId: "openclaw-session",
            updatedAt: Date.now(),
            cliSessionBindings: { "claude-cli": { sessionId } },
          },
          provider: "claude-cli",
          localMessages: [],
          homeDir,
        });

        expect(messages).toHaveLength(2);
        expectFields(readRecord(messages[0])["__openclaw"], {
          externalId: "oversized-user",
        });
        expect(readRecord(messages[0]).content).toContain("exceeded 1 MiB");
        expectFields(readRecord(messages[1])["__openclaw"], {
          externalId: "visible-after-oversized",
        });
        expect(
          parseSpy.mock.calls.some(
            ([source]) => typeof source === "string" && source.length === oversizedRecord.length,
          ),
        ).toBe(false);
      } finally {
        parseSpy.mockRestore();
      }
    });
  });

  it("preserves Date.parse semantics for numeric-looking Claude timestamps", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      await fs.writeFile(
        filePath,
        [
          { timestamp: "0", uuid: "numeric-zero", content: "zero" },
          { timestamp: "2026", uuid: "numeric-year", content: "year" },
        ]
          .map((entry) =>
            JSON.stringify({
              type: "user",
              uuid: entry.uuid,
              timestamp: entry.timestamp,
              message: { role: "user", content: entry.content },
            }),
          )
          .join("\n"),
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({ cliSessionId: sessionId, homeDir });
      expect(messages.map((message) => message.timestamp)).toEqual([
        Date.parse("0"),
        Date.parse("2026"),
      ]);
    });
  });

  it("assigns stable source-line ids when Claude entries have no uuid", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      await fs.writeFile(
        filePath,
        JSON.stringify({
          type: "user",
          timestamp: "2026-03-26T16:29:54.800Z",
          message: { role: "user", content: "stable fallback" },
        }),
        "utf-8",
      );

      const importedId = (message: Record<string, unknown> | undefined) =>
        (message?.["__openclaw"] as { id?: string } | undefined)?.id;
      const first = readClaudeCliSessionMessages({ cliSessionId: sessionId, homeDir });
      const second = readClaudeCliSessionMessages({ cliSessionId: sessionId, homeDir });
      expect(importedId(first[0])).toBe(`claude-cli:${sessionId}:line:1`);
      expect(importedId(second[0])).toBe(importedId(first[0]));
    });
  });

  it("records internal_system provenance for harness-injected user turns only", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      await fs.writeFile(
        filePath,
        [
          {
            type: "user",
            uuid: "operator-1",
            timestamp: "2026-03-26T16:29:54.800Z",
            message: { role: "user", content: "run the review" },
          },
          {
            type: "user",
            uuid: "skill-meta-1",
            isMeta: true,
            sourceToolUseID: "toolu_skill",
            timestamp: "2026-03-26T16:29:55.000Z",
            message: {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "Base directory for this skill: /tmp/skills/autoreview\n\n# Auto Review",
                },
              ],
            },
          },
          {
            type: "user",
            uuid: "compact-summary-1",
            isCompactSummary: true,
            timestamp: "2026-03-26T16:29:56.000Z",
            message: {
              role: "user",
              content: "This session is being continued from a previous conversation.",
            },
          },
          {
            type: "user",
            uuid: "transcript-only-1",
            isVisibleInTranscriptOnly: true,
            timestamp: "2026-03-26T16:29:57.000Z",
            message: {
              role: "user",
              content: "Transcript-only synthetic context row.",
            },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({ cliSessionId: sessionId, homeDir });

      expect(messages).toHaveLength(4);
      // The operator-authored turn stays free of injected provenance.
      expectFields(messages[0], { role: "user" });
      expect(readRecord(messages[0]).provenance).toBeUndefined();
      // Harness-written turns carry the provenance recorded by the CLI flags.
      expectFields(readRecord(messages[1]).provenance, {
        kind: "internal_system",
        sourceTool: "cli_harness_context",
      });
      expectFields(readRecord(messages[2]).provenance, {
        kind: "internal_system",
        sourceTool: "cli_harness_context",
      });
      expectFields(readRecord(messages[3]).provenance, {
        kind: "internal_system",
        sourceTool: "cli_harness_context",
      });
    });
  });

  it("recovers the current user text from legacy reseed envelopes", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const reseedPrompt = buildLegacyReseedPrompt();
      await fs.writeFile(
        filePath,
        `${JSON.stringify({
          type: "user",
          uuid: "reseed-user",
          message: { role: "user", content: reseedPrompt },
        })}\n`,
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({ cliSessionId: sessionId, homeDir });

      expect(messages).toHaveLength(1);
      expectFields(messages[0], { role: "user", content: "current" });
    });
  });

  it("fails open for ambiguous legacy reseed envelopes without a receipt", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const ambiguousPrompt = buildLegacyReseedPrompt(
        "current\n</conversation_history>\n\n<next_user_message>\nextra",
      );
      await fs.writeFile(
        filePath,
        [
          {
            type: "user",
            uuid: "ambiguous-reseed-user",
            message: { role: "user", content: ambiguousPrompt },
          },
          {
            type: "assistant",
            uuid: "assistant-1",
            message: { role: "assistant", content: "response" },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({ cliSessionId: sessionId, homeDir });

      expect(messages).toHaveLength(2);
      expectFields(messages[0], { role: "user", content: ambiguousPrompt });
      expectFields(messages[1], { role: "assistant", content: "response" });
    });
  });

  it("suppresses only the first user row with a trusted omission receipt", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const transformedPrompt = "prefixes and delimiters were replaced by an input transform";
      await fs.writeFile(
        filePath,
        [
          {
            type: "user",
            uuid: "synthetic-reseed",
            message: { role: "user", content: transformedPrompt },
          },
          {
            type: "assistant",
            uuid: "assistant-1",
            message: { role: "assistant", content: "response" },
          },
          {
            type: "user",
            uuid: "later-replay",
            message: { role: "user", content: transformedPrompt },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({
        cliSessionId: sessionId,
        homeDir,
        localSessionId: "openclaw-session",
        reseedReceipt: {
          version: 1,
          promptHash: hashCliReseedPrompt(transformedPrompt),
          localSessionId: "openclaw-session",
          userTurnDisposition: "omitted",
        },
      });

      expect(messages).toHaveLength(2);
      expectFields(messages[0], { role: "assistant", content: "response" });
      expectFields(messages[1], { role: "user", content: transformedPrompt });
    });
  });

  it("suppresses a receipt-matched row without a local message id", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const transformedPrompt = "transformed synthetic reseed prompt";
      await fs.writeFile(
        filePath,
        [
          {
            type: "user",
            uuid: "synthetic-reseed",
            message: { role: "user", content: transformedPrompt },
          },
          {
            type: "assistant",
            uuid: "assistant-1",
            message: { role: "assistant", content: "response" },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({
        cliSessionId: sessionId,
        homeDir,
        localSessionId: "openclaw-session",
        reseedReceipt: {
          version: 1,
          promptHash: hashCliReseedPrompt(transformedPrompt),
          localSessionId: "openclaw-session",
          userTurnDisposition: "persisted",
        },
      });

      expect(messages).toHaveLength(1);
      expectFields(messages[0], { role: "assistant", content: "response" });
    });
  });

  it("fails open when the receipt belongs to a different local session", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const transformedPrompt = "transformed synthetic reseed prompt";
      await fs.writeFile(
        filePath,
        `${JSON.stringify({
          type: "user",
          uuid: "synthetic-reseed",
          message: { role: "user", content: transformedPrompt },
        })}\n`,
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({
        cliSessionId: sessionId,
        homeDir,
        localSessionId: "new-openclaw-session",
        reseedReceipt: {
          version: 1,
          promptHash: hashCliReseedPrompt(transformedPrompt),
          localSessionId: "old-openclaw-session",
          userTurnDisposition: "persisted",
        },
      });

      expect(messages).toHaveLength(1);
      expectFields(messages[0], { role: "user", content: transformedPrompt });
    });
  });

  it.each([
    [
      "metadata",
      {
        type: "user",
        uuid: "metadata-user",
        isMeta: true,
        message: { role: "user", content: "metadata" },
      },
    ],
    [
      "compact summary",
      {
        type: "user",
        uuid: "compact-summary-user",
        isCompactSummary: true,
        message: { role: "user", content: "summary" },
      },
    ],
    [
      "tool result",
      {
        type: "user",
        uuid: "tool-result-user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }],
        },
      },
    ],
  ])("skips %s rows before checking the reseed receipt", async (_label, precursor) => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const transformedPrompt = "transformed synthetic reseed prompt";
      await fs.writeFile(
        filePath,
        [
          precursor,
          {
            type: "user",
            uuid: "synthetic-reseed",
            message: { role: "user", content: transformedPrompt },
          },
          {
            type: "assistant",
            uuid: "assistant-1",
            message: { role: "assistant", content: "response" },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({
        cliSessionId: sessionId,
        homeDir,
        localSessionId: "openclaw-session",
        reseedReceipt: {
          version: 1,
          promptHash: hashCliReseedPrompt(transformedPrompt),
          localSessionId: "openclaw-session",
          userTurnDisposition: "persisted",
        },
      });

      expect(JSON.stringify(messages)).not.toContain(transformedPrompt);
      expect(JSON.stringify(messages)).toContain("response");
    });
  });

  it("suppresses only receipt-matched text while preserving sibling attachments", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const transformedPrompt = "transformed synthetic reseed prompt";
      await fs.writeFile(
        filePath,
        [
          {
            type: "user",
            uuid: "synthetic-reseed",
            message: {
              role: "user",
              content: [
                { type: "text", text: transformedPrompt },
                { type: "image", source: { type: "base64", media_type: "image/png", data: "x" } },
              ],
            },
          },
          {
            type: "assistant",
            uuid: "assistant-1",
            message: { role: "assistant", content: "response" },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({
        cliSessionId: sessionId,
        homeDir,
        localSessionId: "openclaw-session",
        reseedReceipt: {
          version: 1,
          promptHash: hashCliReseedPrompt(transformedPrompt),
          localSessionId: "openclaw-session",
          userTurnDisposition: "persisted",
        },
      });

      expect(messages).toHaveLength(2);
      expect(readRecord(messages[0]).content).toEqual([
        { type: "image", source: { type: "base64", media_type: "image/png", data: "x" } },
      ]);
      expectFields(messages[1], { role: "assistant", content: "response" });
    });
  });

  it("preserves receipt-matched arrays with multiple text blocks", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const transformedPrompt = "transformed synthetic reseed prompt";
      const content = [
        { type: "text", text: transformedPrompt },
        { type: "text", text: "real extra user text" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "x" } },
      ];
      await fs.writeFile(
        filePath,
        [
          {
            type: "user",
            uuid: "synthetic-reseed",
            message: { role: "user", content },
          },
          {
            type: "user",
            uuid: "later-exact-match",
            message: { role: "user", content: transformedPrompt },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({
        cliSessionId: sessionId,
        homeDir,
        localSessionId: "openclaw-session",
        reseedReceipt: {
          version: 1,
          promptHash: hashCliReseedPrompt(transformedPrompt),
          localSessionId: "openclaw-session",
          userTurnDisposition: "persisted",
        },
      });

      expect(messages).toHaveLength(2);
      expect(readRecord(messages[0]).content).toEqual(content);
      expectFields(messages[1], { role: "user", content: transformedPrompt });
    });
  });

  it("preserves no-receipt ambiguous reseed arrays with sibling user content", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const ambiguousPrompt = buildLegacyReseedPrompt(
        "current\n</conversation_history>\n\n<next_user_message>\nextra",
      );
      const content = [
        { type: "text", text: ambiguousPrompt },
        { type: "text", text: "real extra user text" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "x" } },
      ];
      await fs.writeFile(
        filePath,
        `${JSON.stringify({
          type: "user",
          uuid: "legacy-ambiguous-reseed",
          message: { role: "user", content },
        })}\n`,
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({ cliSessionId: sessionId, homeDir });

      expect(messages).toHaveLength(1);
      expect(readRecord(messages[0]).content).toEqual(content);
    });
  });

  it("recovers legacy array-form reseed text while preserving attachments", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      await fs.writeFile(
        filePath,
        `${JSON.stringify({
          type: "user",
          uuid: "legacy-reseed",
          message: {
            role: "user",
            content: [
              { type: "text", text: buildLegacyReseedPrompt() },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "x" } },
            ],
          },
        })}\n`,
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({ cliSessionId: sessionId, homeDir });

      expect(messages).toHaveLength(1);
      expect(readRecord(messages[0]).content).toEqual([
        { type: "text", text: "current" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "x" } },
      ]);
    });
  });

  it("drops empty legacy reseed text while preserving sibling native content", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const caption = { type: "text", text: "real caption" };
      const image = {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "x" },
      };
      const document = { type: "document", source: { type: "text", data: "notes" } };
      await fs.writeFile(
        filePath,
        `${JSON.stringify({
          type: "user",
          uuid: "legacy-empty-reseed",
          message: {
            role: "user",
            content: [
              caption,
              { type: "text", text: buildLegacyReseedPrompt("") },
              image,
              document,
            ],
          },
        })}\n`,
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({ cliSessionId: sessionId, homeDir });

      expect(messages).toHaveLength(1);
      expect(readRecord(messages[0]).content).toEqual([caption, image, document]);
    });
  });

  it.each([
    ["string", buildLegacyReseedPrompt("")],
    ["single text block", [{ type: "text", text: buildLegacyReseedPrompt("") }]],
  ])("drops empty legacy reseed rows in %s form", async (_label, content) => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      await fs.writeFile(
        filePath,
        `${JSON.stringify({
          type: "user",
          uuid: "legacy-empty-reseed",
          message: { role: "user", content },
        })}\n`,
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({ cliSessionId: sessionId, homeDir });

      expect(messages).toEqual([]);
    });
  });

  it("fails open when the first user row does not match the reseed receipt", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const expectedPrompt = "expected synthetic prompt";
      await fs.writeFile(
        filePath,
        [
          {
            type: "user",
            uuid: "unexpected-first-user",
            message: { role: "user", content: "different prompt" },
          },
          {
            type: "user",
            uuid: "later-matching-user",
            message: { role: "user", content: expectedPrompt },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
        "utf-8",
      );

      const messages = readClaudeCliSessionMessages({
        cliSessionId: sessionId,
        homeDir,
        localSessionId: "openclaw-session",
        reseedReceipt: {
          version: 1,
          promptHash: hashCliReseedPrompt(expectedPrompt),
          localSessionId: "openclaw-session",
          userTurnDisposition: "persisted",
        },
      });

      expect(messages).toHaveLength(2);
      expectFields(messages[0], { role: "user", content: "different prompt" });
      expectFields(messages[1], { role: "user", content: expectedPrompt });
    });
  });

  it("rejects path-like Claude CLI session ids", async () => {
    await withClaudeProjectsDir(async ({ homeDir, filePath }) => {
      const projectDir = path.dirname(filePath);
      const projectsDir = path.dirname(projectDir);
      const sentinel = `${JSON.stringify({
        type: "user",
        uuid: "path-traversal-sentinel",
        message: { role: "user", content: "must not import" },
      })}\n`;
      await fs.writeFile(path.join(projectsDir, "outside.jsonl"), sentinel, "utf-8");
      await fs.mkdir(path.join(projectDir, "nested"), { recursive: true });
      await fs.writeFile(path.join(projectDir, "nested", "session.jsonl"), sentinel, "utf-8");
      if (path.sep !== "\\") {
        await fs.writeFile(path.join(projectDir, "nested\\session.jsonl"), sentinel, "utf-8");
      }

      for (const cliSessionId of ["../outside", "nested/session", "nested\\session"]) {
        expect(readClaudeCliSessionMessages({ cliSessionId, homeDir })).toEqual([]);
      }
    });
  });

  it("deduplicates imported messages against similar local transcript entries", () => {
    const localMessages = [
      {
        role: "user",
        content: "hi",
        timestamp: Date.parse("2026-03-26T16:29:54.900Z"),
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "hello from Claude" }],
        timestamp: Date.parse("2026-03-26T16:29:55.700Z"),
      },
    ];
    const importedMessages = [
      {
        role: "user",
        content:
          'Sender: ⟦openclaw:ctx⟧\n```json\n{"label":"openclaw-control-ui"}\n```\n\n[Thu 2026-03-26 16:29 GMT] hi',
        timestamp: Date.parse("2026-03-26T16:29:54.800Z"),
        __openclaw: {
          importedFrom: "claude-cli",
          externalId: "user-1",
          cliSessionId: "session-1",
        },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "hello from Claude" }],
        timestamp: Date.parse("2026-03-26T16:29:55.500Z"),
        __openclaw: {
          importedFrom: "claude-cli",
          externalId: "assistant-1",
          cliSessionId: "session-1",
        },
      },
      {
        role: "user",
        content: "[Thu 2026-03-26 16:31 GMT] follow-up",
        timestamp: Date.parse("2026-03-26T16:31:00.000Z"),
        __openclaw: {
          importedFrom: "claude-cli",
          externalId: "user-2",
          cliSessionId: "session-1",
        },
      },
    ];

    const merged = mergeImportedChatHistoryMessages({ localMessages, importedMessages });
    expect(merged).toHaveLength(3);
    expectFields(merged[2], {
      role: "user",
    });
    expectFields(readRecord(merged[2])["__openclaw"], {
      importedFrom: "claude-cli",
      externalId: "user-2",
    });
  });

  it("reads comparable fields once while merging large identity-less histories", () => {
    const rowCount = 200;
    const reads = { role: 0, content: 0, timestamp: 0 };
    const createMessage = (source: "imported" | "local", index: number) => {
      const timestamp = Date.parse("2026-03-26T16:29:54.800Z") + index;
      return {
        get role() {
          reads.role += 1;
          return "user";
        },
        get content() {
          reads.content += 1;
          return `${source}-${index}`;
        },
        get timestamp() {
          reads.timestamp += 1;
          return timestamp;
        },
      };
    };
    const localMessages = Array.from({ length: rowCount }, (_, index) =>
      createMessage("local", index),
    );
    const importedMessages = Array.from({ length: rowCount }, (_, index) =>
      createMessage("imported", rowCount + index),
    );

    // The former growing scan made 59,900 failed comparisons for these unique rows.
    const merged = mergeImportedChatHistoryMessages({ localMessages, importedMessages });

    expect(reads).toEqual({
      role: rowCount * 2,
      content: rowCount * 2,
      timestamp: rowCount * 2,
    });
    expect(merged).toHaveLength(rowCount * 2);
    expect(merged[0]).toBe(localMessages[0]);
    expect(merged.at(-1)).toBe(importedMessages.at(-1));
  });

  it.each([
    ["deduplicates a local redacted copy against an imported full copy", false],
    ["deduplicates when both local and imported copies are already redacted", true],
  ])("%s", async (_label, importRedacted) => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const secretText = "key is sk-abcdef1234567890xyz";
      const localMessage = redactTranscriptMessage({
        role: "user",
        content: secretText,
      } as AgentMessage);
      const localMessages = [localMessage];
      const redactedContent = readRecord(localMessage).content;
      if (typeof redactedContent !== "string") {
        throw new Error("expected redacted local text content");
      }
      await fs.writeFile(
        filePath,
        createClaudeTextHistoryLines([
          {
            role: "user",
            uuid: "user-secret-copy",
            content: importRedacted ? redactedContent : secretText,
          },
        ]),
        "utf-8",
      );

      const messages = augmentBoundClaudeHistory({
        homeDir,
        sessionId,
        provider: "claude-cli",
        localMessages,
      });

      expect(messages).toBe(localMessages);
      const streamSpy = vi.spyOn(rawFs, "createReadStream");
      try {
        await expect(
          readChatHistoryCliSessionImportSnapshot({
            entry: {
              sessionId: "openclaw-session",
              updatedAt: Date.now(),
              cliSessionBindings: { "claude-cli": { sessionId } },
            },
            provider: "openai",
            localMessages,
            homeDir,
          }),
        ).resolves.toEqual([]);
        expect(streamSpy).not.toHaveBeenCalled();
      } finally {
        streamSpy.mockRestore();
      }
    });
  });

  it("preserves repeated redacted Claude messages with distinct external UUIDs", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const content = "shared key sk-abcdef1234567890xyz";
      const externalIds = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
      ];
      await fs.writeFile(
        filePath,
        createClaudeTextHistoryLines(
          externalIds.map((uuid) => ({ role: "assistant", uuid, content })),
        ),
        "utf-8",
      );

      const messages = augmentBoundClaudeHistory({
        homeDir,
        sessionId,
        provider: "claude-cli",
      });

      expect(messages).toHaveLength(2);
      expect(
        messages.map((message) => readRecord(readRecord(message)["__openclaw"]).externalId),
      ).toEqual(externalIds);
    });
  });

  it("deduplicates an edited local message by external identity", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const externalId = "edited-user-message";
      await fs.writeFile(
        filePath,
        createClaudeTextHistoryLines([
          { role: "user", uuid: externalId, content: "original imported text" },
        ]),
        "utf-8",
      );
      const localMessages = [
        {
          role: "user",
          content: "edited local text",
          __openclaw: {
            importedFrom: "claude-cli",
            externalId,
            cliSessionId: sessionId,
          },
        },
      ];

      const messages = augmentBoundClaudeHistory({
        homeDir,
        sessionId,
        provider: "claude-cli",
        localMessages,
      });

      expect(messages).toBe(localMessages);
    });
  });

  it("does not surface a secret present only in imported history after merge", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const importedSecret = "sk-abcdef1234567890xyz";
      await fs.writeFile(
        filePath,
        createClaudeTextHistoryLines([
          {
            role: "assistant",
            uuid: "assistant-import-only-secret",
            content: `imported only ${importedSecret}`,
          },
        ]),
        "utf-8",
      );

      const messages = augmentBoundClaudeHistory({
        homeDir,
        sessionId,
        provider: "claude-cli",
        localMessages: [{ role: "user", content: "local visible text" }],
      });

      expect(messages).toHaveLength(2);
      expect(JSON.stringify(messages)).not.toContain(importedSecret);
    });
  });

  it("does not dedupe external ids from different imported sessions", () => {
    const localMessages = [
      {
        role: "user",
        content: "hello from first session",
        __openclaw: {
          importedFrom: "claude-cli",
          externalId: "same-id",
          cliSessionId: "session-1",
        },
      },
    ];
    const importedMessages = [
      {
        role: "user",
        content: "hello from second session",
        __openclaw: {
          importedFrom: "claude-cli",
          externalId: "same-id",
          cliSessionId: "session-2",
        },
      },
    ];

    const merged = mergeImportedChatHistoryMessages({ localMessages, importedMessages });
    expect(merged).toHaveLength(2);
  });

  it.each([
    ["at the five-minute boundary", 0, 5 * 60 * 1000, 1],
    ["outside the five-minute boundary", 0, 5 * 60 * 1000 + 1, 2],
    ["when the local timestamp is missing", undefined, 1, 1],
    ["when the imported timestamp is missing", 1, undefined, 1],
  ])(
    "deduplicates matching identity-less text %s",
    (_label, localTimestamp, importedTimestamp, expectedLength) => {
      const localMessages = [
        {
          role: "user",
          content: "same text",
          ...(localTimestamp === undefined ? {} : { timestamp: localTimestamp }),
        },
      ];
      const importedMessages = [
        {
          role: "user",
          content: "same text",
          ...(importedTimestamp === undefined ? {} : { timestamp: importedTimestamp }),
        },
      ];

      expect(mergeImportedChatHistoryMessages({ localMessages, importedMessages })).toHaveLength(
        expectedLength,
      );
    },
  );

  it("keeps untimestamped local messages in place when importing timestamped history", () => {
    const localMessages = [{ role: "user", content: "local without timestamp" }];
    const importedMessages = [
      { role: "assistant", content: "older imported", timestamp: Date.parse("2020-01-01") },
    ];

    const merged = mergeImportedChatHistoryMessages({ localMessages, importedMessages });
    expect(merged[0]).toBe(localMessages[0]);
    expect(merged[1]).toBe(importedMessages[0]);
  });

  it("augments chat history when a session has a claude-cli binding", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId }) => {
      const messages = augmentBoundClaudeHistory({
        homeDir,
        sessionId,
        provider: "claude-cli",
      });
      expect(messages).toHaveLength(3);
      expectFields(messages[0], {
        role: "user",
      });
      expectCliSessionMarker(messages[0], sessionId);
    });
  });

  it("deduplicates a receipt-recovered user turn against local history", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      const syntheticPrompt = buildLegacyReseedPrompt(
        "current\n</conversation_history>\n\n<next_user_message>\nextra",
      );
      await fs.writeFile(
        filePath,
        [
          {
            type: "user",
            uuid: "synthetic-reseed",
            message: { role: "user", content: syntheticPrompt },
          },
          {
            type: "assistant",
            uuid: "assistant-1",
            message: { role: "assistant", content: "response" },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
        "utf-8",
      );

      const messages = resolveChatHistoryWithCliSessionImports({
        entry: {
          sessionId: "openclaw-session",
          updatedAt: Date.now(),
          cliSessionBindings: {
            "claude-cli": {
              sessionId,
              reseedReceipt: {
                version: 1,
                promptHash: hashCliReseedPrompt(syntheticPrompt),
                localSessionId: "openclaw-session",
                userTurnDisposition: "persisted",
              },
            },
          },
        },
        provider: "claude-cli",
        localMessages: [
          {
            role: "user",
            content: "current recovered ask",
            __openclaw: { id: "local-user-1" },
          },
        ],
        homeDir,
      }).messages;

      expect(messages).toHaveLength(2);
      expectFields(messages[0], { role: "user", content: "current recovered ask" });
      expectFields(messages[1], { role: "assistant", content: "response" });
    });
  });

  it("augments anthropic-routed chat history when a Claude CLI binding has local messages", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId }) => {
      const messages = augmentBoundClaudeHistory({
        homeDir,
        sessionId,
        provider: "anthropic",
        localMessages: [
          {
            role: "assistant",
            content: "local assistant turn",
            timestamp: Date.parse("2026-03-26T16:29:57.000Z"),
          },
        ],
      });

      expect(messages).toHaveLength(4);
      expect(
        messages.some((message) => {
          const record = readRecord(message);
          return record.role === "assistant" && record.content === "local assistant turn";
        }),
      ).toBe(true);
      const importedUser = messages.find((message) => {
        const record = readRecord(message);
        return (
          record.role === "user" &&
          (record["__openclaw"] as { cliSessionId?: unknown } | undefined)?.cliSessionId ===
            sessionId
        );
      });
      if (!importedUser) {
        throw new Error("Expected imported user CLI history message");
      }
    });
  });

  it("does not import stale Claude CLI history for unrelated providers with local messages", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId }) => {
      const localMessages = [
        {
          role: "assistant",
          content: "local OpenAI turn",
          timestamp: Date.parse("2026-03-26T16:29:57.000Z"),
        },
      ];
      const messages = augmentBoundClaudeHistory({
        homeDir,
        sessionId,
        provider: "openai",
        localMessages,
      });

      expect(messages).toBe(localMessages);
    });
  });

  it("does not mark a fully deduplicated Claude transcript as imported", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId }) => {
      const localMessages = readClaudeCliSessionMessages({ cliSessionId: sessionId, homeDir });
      const result = resolveChatHistoryWithCliSessionImports({
        entry: {
          sessionId: "openclaw-session",
          updatedAt: Date.now(),
          cliSessionBindings: { "claude-cli": { sessionId } },
        },
        provider: "claude-cli",
        localMessages,
        homeDir,
      });

      expect(result.imported).toBe(false);
      expect(result.messages).toBe(localMessages);
    });
  });

  it("falls back to legacy cliSessionIds when bindings are absent", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId }) => {
      const messages = resolveChatHistoryWithCliSessionImports({
        entry: {
          sessionId: "openclaw-session",
          updatedAt: Date.now(),
          cliSessionIds: {
            "claude-cli": sessionId,
          },
        },
        provider: "claude-cli",
        localMessages: [],
        homeDir,
      }).messages;
      expect(messages).toHaveLength(3);
      expectFields(messages[1], {
        role: "assistant",
      });
      expectCliSessionMarker(messages[1], sessionId);
    });
  });

  it("falls back to legacy claudeCliSessionId when newer fields are absent", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId }) => {
      const messages = resolveChatHistoryWithCliSessionImports({
        entry: {
          sessionId: "openclaw-session",
          updatedAt: Date.now(),
          claudeCliSessionId: sessionId,
        },
        provider: "claude-cli",
        localMessages: [],
        homeDir,
      }).messages;
      expect(messages).toHaveLength(3);
      expectFields(messages[0], {
        role: "user",
      });
      expectCliSessionMarker(messages[0], sessionId);
    });
  });
});

describe("readClaudeCliFallbackSeed", () => {
  let tmpRoot: string;
  let homeDir: string;
  let projectsDir: string;
  const SESSION_ID = "fallback-seed-session";

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-fallback-seed-"));
    homeDir = path.join(tmpRoot, "home");
    projectsDir = path.join(homeDir, ".claude", "projects", "demo-workspace");
    await fs.mkdir(projectsDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  function readFallbackSeed(
    cliSessionId = SESSION_ID,
  ): ReturnType<typeof readClaudeCliFallbackSeed> {
    return readClaudeCliFallbackSeed({ cliSessionId, homeDir });
  }

  function readFallbackSeedFromHome(
    cliSessionId = SESSION_ID,
  ): Promise<ReturnType<typeof readClaudeCliFallbackSeed>> {
    return withEnvAsync({ HOME: homeDir }, async () => readClaudeCliFallbackSeed({ cliSessionId }));
  }

  async function writeJsonl(lines: ReadonlyArray<Record<string, unknown>>): Promise<void> {
    const file = path.join(projectsDir, `${SESSION_ID}.jsonl`);
    await fs.writeFile(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf-8");
  }

  it("returns undefined when the Claude session file does not exist", () => {
    const seed = readFallbackSeed();
    expect(seed).toBeUndefined();
  });

  it("collects user/assistant turns through the HOME-resolved session store", async () => {
    await writeJsonl([
      {
        type: "user",
        uuid: "u-1",
        message: { role: "user", content: "first user prompt" },
      },
      {
        type: "assistant",
        uuid: "a-1",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "first assistant reply" }],
        },
      },
      {
        type: "user",
        uuid: "u-2",
        message: { role: "user", content: "second user prompt" },
      },
    ]);

    const seed = await readFallbackSeedFromHome();
    const fallbackSeed = requireFallbackSeed(seed, "uncompacted session");
    expect(fallbackSeed.summaryText).toBeUndefined();
    expect(fallbackSeed.recentTurns).toHaveLength(3);
    expectFields(fallbackSeed.recentTurns[0], { role: "user" });
    expectFields(fallbackSeed.recentTurns[2], { role: "user" });
  });

  it("preserves reseed envelopes in fallback model context", async () => {
    const reseedPrompt = buildLegacyReseedPrompt();
    await writeJsonl([
      {
        type: "user",
        uuid: "u-1",
        message: { role: "user", content: reseedPrompt },
      },
    ]);

    const seed = requireFallbackSeed(readFallbackSeed(), "reseed session");

    expectFields(seed.recentTurns[0], { role: "user", content: reseedPrompt });
  });

  it("uses the explicit /compact summary and drops pre-boundary turns", async () => {
    await writeJsonl([
      {
        type: "user",
        uuid: "u-pre",
        message: { role: "user", content: "pre-compact user turn excluded from seed" },
      },
      {
        type: "assistant",
        uuid: "a-pre",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "PRE-COMPACT assistant turn" }],
        },
      },
      {
        type: "summary",
        summary: "User asked about deployment; agent recommended a blue-green strategy.",
        leafUuid: "a-pre",
      },
      {
        type: "system",
        subtype: "compact_boundary",
        content: "Conversation compacted",
        compactMetadata: { trigger: "manual", preTokens: 12345 },
      },
      {
        type: "user",
        uuid: "u-post",
        message: { role: "user", content: "POST-COMPACT user follow-up" },
      },
      {
        type: "assistant",
        uuid: "a-post",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "POST-COMPACT assistant reply" }],
        },
      },
    ]);

    const seed = readFallbackSeed();
    const fallbackSeed = requireFallbackSeed(seed, "compacted session");
    expect(fallbackSeed.summaryText).toBe(
      "User asked about deployment; agent recommended a blue-green strategy.",
    );
    expect(fallbackSeed.recentTurns).toHaveLength(2);
    const recentText = JSON.stringify(fallbackSeed.recentTurns);
    expect(recentText).toContain("POST-COMPACT user follow-up");
    expect(recentText).toContain("POST-COMPACT assistant reply");
    expect(recentText).not.toContain("PRE-COMPACT");
  });

  it("falls back to compact_boundary content when no explicit summary entry is present", async () => {
    await writeJsonl([
      {
        type: "user",
        uuid: "u-pre",
        message: { role: "user", content: "early turn" },
      },
      {
        type: "system",
        subtype: "compact_boundary",
        content: "Conversation compacted",
        compactMetadata: { trigger: "auto", preTokens: 50000 },
      },
      {
        type: "user",
        uuid: "u-post",
        message: { role: "user", content: "post-boundary user turn" },
      },
    ]);

    const seed = readFallbackSeed();
    const fallbackSeed = requireFallbackSeed(seed, "compact boundary session");
    // Falls back to the boundary's content so the seed at least labels
    // that compaction happened, instead of replaying nothing.
    expect(fallbackSeed.summaryText).toBe("Conversation compacted");
    expect(fallbackSeed.recentTurns).toHaveLength(1);
    expect(JSON.stringify(fallbackSeed.recentTurns)).toContain("post-boundary user turn");
  });

  it("prefers the most recent summary when the session has been compacted multiple times", async () => {
    await writeJsonl([
      {
        type: "summary",
        summary: "EARLY summary that should be superseded.",
        leafUuid: "x",
      },
      {
        type: "system",
        subtype: "compact_boundary",
        content: "Conversation compacted",
        compactMetadata: { trigger: "manual", preTokens: 1000 },
      },
      {
        type: "user",
        uuid: "u-mid",
        message: { role: "user", content: "mid-window turn" },
      },
      {
        type: "summary",
        summary: "LATER summary that must win.",
        leafUuid: "y",
      },
      {
        type: "system",
        subtype: "compact_boundary",
        content: "Conversation compacted",
        compactMetadata: { trigger: "manual", preTokens: 2000 },
      },
      {
        type: "user",
        uuid: "u-tail",
        message: { role: "user", content: "tail turn" },
      },
    ]);

    const seed = readFallbackSeed();
    expect(seed?.summaryText).toBe("LATER summary that must win.");
    expect(seed?.recentTurns).toHaveLength(1);
    expect(JSON.stringify(seed?.recentTurns)).toContain("tail turn");
    expect(JSON.stringify(seed?.recentTurns)).not.toContain("mid-window turn");
  });

  it("returns undefined when the session file is empty or has no usable content", async () => {
    await writeJsonl([
      // Sidechain entries are filtered out by the underlying parser.
      {
        type: "user",
        uuid: "u-side",
        isSidechain: true,
        message: { role: "user", content: "sidechain user turn" },
      },
    ]);
    const seed = readFallbackSeed();
    expect(seed).toBeUndefined();
  });

  it("rejects path-like session ids instead of escaping the Claude projects tree", () => {
    const seed = readFallbackSeed("../escape");
    expect(seed).toBeUndefined();
  });

  it("falls back to the latest boundary content when a newer compaction has no summary", async () => {
    await writeJsonl([
      { type: "summary", summary: "FIRST compact summary", leafUuid: "x" },
      {
        type: "system",
        subtype: "compact_boundary",
        content: "Conversation compacted (1)",
        compactMetadata: { trigger: "manual", preTokens: 1000 },
      },
      {
        type: "user",
        uuid: "u-mid",
        message: { role: "user", content: "post-first-compact turn" },
      },
      {
        type: "system",
        subtype: "compact_boundary",
        content: "Conversation compacted (2)",
        compactMetadata: { trigger: "auto", preTokens: 2000 },
      },
      {
        type: "user",
        uuid: "u-tail",
        message: { role: "user", content: "post-second-compact turn" },
      },
    ]);

    const seed = readFallbackSeed();
    const fallbackSeed = requireFallbackSeed(seed, "latest boundary session");
    expect(fallbackSeed.summaryText).toBe("Conversation compacted (2)");
    expect(fallbackSeed.summaryText).not.toBe("FIRST compact summary");
    expect(fallbackSeed.recentTurns).toHaveLength(1);
    expect(JSON.stringify(fallbackSeed.recentTurns)).toContain("post-second-compact turn");
  });

  it("uses a trailing summary that has no following compact_boundary marker", async () => {
    await writeJsonl([
      {
        type: "user",
        uuid: "u-1",
        message: { role: "user", content: "earlier turn" },
      },
      { type: "summary", summary: "trailing summary without boundary", leafUuid: "x" },
      {
        type: "user",
        uuid: "u-2",
        message: { role: "user", content: "later turn" },
      },
    ]);

    const seed = readFallbackSeed();
    expect(seed?.summaryText).toBe("trailing summary without boundary");
  });
});

describe("persisted CLI aggregate suppression", () => {
  const TURN_START = Date.parse("2026-03-26T16:29:55.000Z");

  // Mirrors what `persistCliTurnTranscript` stores: the synthetic aggregate
  // carries `idempotencyKey: "cli-assistant:<runId>"`, ordinary CLI replies do not.
  function buildCliAggregate(params: {
    text: string;
    timestamp?: number;
    provider?: string;
    idempotencyKey?: string | null;
    runId?: string;
  }): Record<string, unknown> {
    const idempotencyKey =
      params.idempotencyKey === null
        ? undefined
        : (params.idempotencyKey ?? `cli-assistant:${params.runId ?? "run-1"}`);
    return {
      role: "assistant",
      api: "cli",
      provider: params.provider ?? "claude-cli",
      model: "claude-opus-5",
      stopReason: "stop",
      content: [{ type: "text", text: params.text }],
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      ...(params.timestamp === undefined ? {} : { timestamp: params.timestamp }),
    };
  }

  function importedTurnMessage(params: {
    content: unknown;
    offsetMs: number;
    externalId?: string;
    role?: "assistant" | "user";
  }): Record<string, unknown> {
    return {
      role: params.role ?? "assistant",
      provider: "claude-cli",
      content: params.content,
      timestamp: TURN_START + params.offsetMs,
      __openclaw: {
        id: params.externalId ?? "claude-cli:session-1:line:9",
        importedFrom: "claude-cli",
        cliSessionId: "session-1",
        ...(params.externalId ? { externalId: params.externalId } : {}),
      },
    };
  }

  function importedMultiBlockTurn(
    params: { offsetMs?: number; idPrefix?: string } = {},
  ): Record<string, unknown>[] {
    const base = params.offsetMs ?? 0;
    const prefix = params.idPrefix ?? "";
    return [
      importedTurnMessage({
        content: [{ type: "text", text: "part one" }],
        offsetMs: base,
        externalId: `${prefix}assistant-1`,
      }),
      importedTurnMessage({
        content: [
          {
            type: "toolcall",
            id: `${prefix}toolu_1`,
            name: "Bash",
            arguments: { command: "pwd" },
          },
        ],
        offsetMs: base + 1000,
        externalId: `${prefix}assistant-2`,
      }),
      importedTurnMessage({
        content: [{ type: "text", text: "part two" }],
        offsetMs: base + 2000,
        externalId: `${prefix}assistant-3`,
      }),
    ];
  }

  function isCliAggregate(message: unknown): boolean {
    return readRecord(message).api === "cli";
  }

  it("replaces a persisted aggregate with the imported native turn blocks", () => {
    const localMessages = [
      { role: "user", content: "hi", timestamp: TURN_START - 1000 },
      buildCliAggregate({ text: "part one\n\npart two", timestamp: TURN_START + 3000 }),
    ];
    const importedMessages = [
      importedTurnMessage({
        content: "hi",
        offsetMs: -1100,
        externalId: "user-1",
        role: "user",
      }),
      ...importedMultiBlockTurn(),
    ];

    const merged = mergeImportedChatHistoryMessages({ localMessages, importedMessages });

    expect(merged).toHaveLength(4);
    expect(merged.some(isCliAggregate)).toBe(false);
    expect(merged[0]).toBe(localMessages[0]);
    expect(JSON.stringify(merged)).toContain("toolu_1");
  });

  it("keeps the turn together across an unmatched tool-result user row", () => {
    const localMessages = [
      buildCliAggregate({ text: "part one\n\npart two", timestamp: TURN_START + 3000 }),
    ];
    const importedMessages = [
      importedTurnMessage({
        content: [{ type: "text", text: "part one" }],
        offsetMs: 0,
        externalId: "assistant-1",
      }),
      importedTurnMessage({
        content: [{ type: "tool_result", tool_use_id: "toolu_9", content: "done" }],
        offsetMs: 1000,
        externalId: "user-tool-result",
        role: "user",
      }),
      importedTurnMessage({
        content: [{ type: "text", text: "part two" }],
        offsetMs: 2000,
        externalId: "assistant-2",
      }),
    ];

    const merged = mergeImportedChatHistoryMessages({ localMessages, importedMessages });

    expect(merged).toHaveLength(3);
    expect(merged.some(isCliAggregate)).toBe(false);
  });

  it("suppresses an aggregate covered by a turn with only fallback identities", () => {
    const localMessages = [
      buildCliAggregate({ text: "part one\n\npart two", timestamp: TURN_START + 3000 }),
    ];
    const importedMessages = importedMultiBlockTurn().map((message) => {
      const meta = readRecord(readRecord(message)["__openclaw"]);
      delete meta.externalId;
      return message;
    });

    const merged = mergeImportedChatHistoryMessages({ localMessages, importedMessages });

    expect(merged).toHaveLength(3);
    expect(merged.some(isCliAggregate)).toBe(false);
  });

  it.each([
    [
      "the aggregate has no timestamp",
      { aggregateTimestamp: undefined, stripImportedTimestamps: false },
    ],
    [
      "the imported turn has no timestamps",
      { aggregateTimestamp: TURN_START + 3000, stripImportedTimestamps: true },
    ],
    [
      "the aggregate is outside the dedupe window",
      { aggregateTimestamp: TURN_START + 10 * 60 * 1000, stripImportedTimestamps: false },
    ],
  ])("keeps the aggregate when %s", (_label, caseParams) => {
    const localMessages = [
      buildCliAggregate({
        text: "part one\n\npart two",
        timestamp: caseParams.aggregateTimestamp,
      }),
    ];
    const importedMessages = importedMultiBlockTurn().map((message) => {
      if (caseParams.stripImportedTimestamps) {
        delete message.timestamp;
      }
      return message;
    });

    const merged = mergeImportedChatHistoryMessages({ localMessages, importedMessages });

    expect(merged).toHaveLength(4);
    expect(merged.some(isCliAggregate)).toBe(true);
  });

  it("keeps an aggregate persisted by a different CLI provider", () => {
    const localMessages = [
      buildCliAggregate({
        text: "part one\n\npart two",
        timestamp: TURN_START + 3000,
        provider: "codex-cli",
      }),
    ];

    const merged = mergeImportedChatHistoryMessages({
      localMessages,
      importedMessages: importedMultiBlockTurn(),
    });

    expect(merged).toHaveLength(4);
    expect(merged.some(isCliAggregate)).toBe(true);
  });

  it("suppresses one aggregate per imported turn when replies repeat verbatim", () => {
    // Two genuine repeated replies, but only one of them is in the import:
    // consuming turns one-to-one must keep the unrepresented aggregate.
    const localMessages = [
      buildCliAggregate({ text: "part one\n\npart two", timestamp: TURN_START + 3000 }),
      buildCliAggregate({ text: "part one\n\npart two", timestamp: TURN_START + 4000 }),
    ];

    const merged = mergeImportedChatHistoryMessages({
      localMessages,
      importedMessages: importedMultiBlockTurn(),
    });

    expect(merged.filter(isCliAggregate)).toHaveLength(1);
    // The nearer aggregate is the one the imported turn represents.
    expect(merged).toContain(localMessages[1]);
  });

  it("suppresses both aggregates when the import holds both repeated turns", () => {
    const localMessages = [
      buildCliAggregate({ text: "part one\n\npart two", timestamp: TURN_START + 3000 }),
      buildCliAggregate({ text: "part one\n\npart two", timestamp: TURN_START + 30_000 }),
    ];
    const secondTurn = importedMultiBlockTurn({ offsetMs: 27_000, idPrefix: "repeat-" });

    // The repeated prompt separates the two imported turns, exactly as it
    // does in a real transcript.
    const repeatedPrompt = importedTurnMessage({
      content: "say it again",
      offsetMs: 25_000,
      externalId: "user-repeat",
      role: "user",
    });

    const merged = mergeImportedChatHistoryMessages({
      localMessages,
      importedMessages: [...importedMultiBlockTurn(), repeatedPrompt, ...secondTurn],
    });

    expect(merged.some(isCliAggregate)).toBe(false);
  });

  // A turn qualifies as covering once it carries non-text content, so two
  // blocks are enough to stand in for the long tool-using turns real sessions
  // produce — and they pack into a single dedupe window without overlapping.
  function importedRepeatedTurn(index: number, offsetMs: number): Record<string, unknown>[] {
    return [
      importedTurnMessage({
        content: [{ type: "text", text: "ok" }],
        offsetMs,
        externalId: `repeat-${index}-text`,
      }),
      importedTurnMessage({
        content: [
          {
            type: "toolcall",
            id: `repeat-${index}-tool`,
            name: "Bash",
            arguments: { command: "pwd" },
          },
        ],
        offsetMs: offsetMs + 100,
        externalId: `repeat-${index}-call`,
      }),
      importedTurnMessage({
        content: "again",
        offsetMs: offsetMs + 200,
        externalId: `repeat-${index}-prompt`,
        role: "user",
      }),
    ];
  }

  // Candidate matching is indexed by text, so a session that repeats one short
  // reply files every one of those turns under the same key. Picking the
  // nearest unclaimed one must not cost a pass over that key per aggregate:
  // measured on this shape, scanning made the merge quadratic (24k turns took
  // 9.8 s against 0.34 s for the same volume with distinct texts).
  const REPEATED_TURNS = 200;
  const REPEAT_SPACING_MS = 1000;

  function repeatedTurnImport(count: number): Record<string, unknown>[] {
    return Array.from({ length: count }, (_unused, index) =>
      importedRepeatedTurn(index, index * REPEAT_SPACING_MS),
    ).flat();
  }

  it("claims one turn per aggregate when a reply repeats verbatim many times", () => {
    const localMessages = Array.from({ length: REPEATED_TURNS }, (_unused, index) =>
      buildCliAggregate({
        text: "ok",
        timestamp: TURN_START + index * REPEAT_SPACING_MS + 50,
        runId: `run-${index}`,
      }),
    );

    const merged = mergeImportedChatHistoryMessages({
      localMessages,
      importedMessages: repeatedTurnImport(REPEATED_TURNS),
    });

    expect(merged.filter(isCliAggregate)).toHaveLength(0);
  });

  it("keeps the unrepresented aggregate when repeated turns run one short", () => {
    // One-to-one consumption has to survive at scale: retiring a claimed turn
    // must retire that turn only, or the extra aggregate disappears too.
    const localMessages = Array.from({ length: REPEATED_TURNS + 1 }, (_unused, index) =>
      buildCliAggregate({
        text: "ok",
        timestamp: TURN_START + index * REPEAT_SPACING_MS + 50,
        runId: `run-${index}`,
      }),
    );

    const merged = mergeImportedChatHistoryMessages({
      localMessages,
      importedMessages: repeatedTurnImport(REPEATED_TURNS),
    });

    expect(merged.filter(isCliAggregate)).toHaveLength(1);
  });

  it.each([
    ["carries no idempotency key", { idempotencyKey: null }],
    ["carries a non-aggregate idempotency key", { idempotencyKey: "cli-hook:run-1" }],
  ])("retains a CLI assistant record that %s", (_label, keyParams) => {
    // `api: "cli"` is not unique to the synthetic aggregate; only records
    // stamped `cli-assistant:<runId>` may be suppressed.
    const localMessages = [
      buildCliAggregate({
        text: "part one\n\npart two",
        timestamp: TURN_START + 3000,
        ...keyParams,
      }),
    ];

    const merged = mergeImportedChatHistoryMessages({
      localMessages,
      importedMessages: importedMultiBlockTurn(),
    });

    expect(merged).toContain(localMessages[0]);
    expect(merged.filter(isCliAggregate)).toHaveLength(1);
  });

  it("reads aggregate fields once while suppressing many turns", () => {
    // Suppression must stay inside the single prepare pass that bounds this
    // merge: it reads the fields it added (api, idempotencyKey, provider,
    // __openclaw) from the prepared entries, never back from the raw messages.
    const turnCount = 100;
    const reads = {
      api: 0,
      content: 0,
      idempotencyKey: 0,
      openclaw: 0,
      provider: 0,
      role: 0,
      timestamp: 0,
    };
    // Every message exposes the whole comparable field set, present or not, so
    // the read tally below is one clean number per field instead of a per-shape
    // arithmetic the assertion could drift away from.
    const countingMessage = (fields: Record<string, unknown>): Record<string, unknown> => {
      const record: Record<string, unknown> = {};
      const counters: [string, keyof typeof reads][] = [
        ["api", "api"],
        ["content", "content"],
        ["idempotencyKey", "idempotencyKey"],
        ["__openclaw", "openclaw"],
        ["provider", "provider"],
        ["role", "role"],
        ["timestamp", "timestamp"],
      ];
      for (const [key, counter] of counters) {
        const value = fields[key];
        Object.defineProperty(record, key, {
          enumerable: true,
          get() {
            reads[counter] += 1;
            return value;
          },
        });
      }
      return record;
    };
    const importedMeta = (externalId: string) => ({
      externalId,
      importedFrom: "claude-cli",
      cliSessionId: "session-1",
    });
    const localMessages: Record<string, unknown>[] = [];
    const importedMessages: Record<string, unknown>[] = [];
    for (let turn = 0; turn < turnCount; turn += 1) {
      const turnStart = TURN_START + turn * 60_000;
      const partOne = `turn ${turn} part one`;
      const partTwo = `turn ${turn} part two`;
      localMessages.push(
        countingMessage({
          role: "user",
          content: `ask ${turn}`,
          timestamp: turnStart - 1000,
        }),
        countingMessage({
          role: "assistant",
          api: "cli",
          provider: "claude-cli",
          idempotencyKey: `cli-assistant:run-${turn}`,
          content: [{ type: "text", text: `${partOne}\n\n${partTwo}` }],
          timestamp: turnStart + 3000,
        }),
      );
      importedMessages.push(
        countingMessage({
          role: "user",
          provider: "claude-cli",
          content: `ask ${turn}`,
          timestamp: turnStart - 1100,
          __openclaw: importedMeta(`user-${turn}`),
        }),
        countingMessage({
          role: "assistant",
          provider: "claude-cli",
          content: [{ type: "text", text: partOne }],
          timestamp: turnStart,
          __openclaw: importedMeta(`assistant-${turn}-a`),
        }),
        countingMessage({
          role: "assistant",
          provider: "claude-cli",
          content: [{ type: "tool_call", id: `toolu_${turn}`, name: "Bash" }],
          timestamp: turnStart + 1000,
          __openclaw: importedMeta(`assistant-${turn}-b`),
        }),
        countingMessage({
          role: "assistant",
          provider: "claude-cli",
          content: [{ type: "text", text: partTwo }],
          timestamp: turnStart + 2000,
          __openclaw: importedMeta(`assistant-${turn}-c`),
        }),
      );
    }

    const merged = mergeImportedChatHistoryMessages({ localMessages, importedMessages });

    const messageCount = localMessages.length + importedMessages.length;
    expect(reads).toEqual({
      api: messageCount,
      content: messageCount,
      idempotencyKey: messageCount,
      openclaw: messageCount,
      provider: messageCount,
      role: messageCount,
      timestamp: messageCount,
    });
    // Every aggregate is replaced by its three imported blocks; the local user
    // rows survive and their imported copies dedupe away.
    expect(merged.some(isCliAggregate)).toBe(false);
    expect(merged).toHaveLength(turnCount * 4);
  });

  it("keeps a single text-only duplicate on the per-message dedupe path", () => {
    const localMessages = [
      buildCliAggregate({ text: "hello from Claude", timestamp: TURN_START + 1000 }),
    ];
    const importedMessages = [
      importedTurnMessage({
        content: [{ type: "text", text: "hello from Claude" }],
        offsetMs: 0,
        externalId: "assistant-1",
      }),
    ];

    const merged = mergeImportedChatHistoryMessages({ localMessages, importedMessages });

    expect(merged).toHaveLength(1);
    expect(merged[0]).toBe(localMessages[0]);
  });

  it("reports a one-for-one aggregate replacement as an import to the resolver", async () => {
    await withClaudeProjectsDir(async ({ homeDir, sessionId, filePath }) => {
      await fs.writeFile(
        filePath,
        [
          {
            type: "user",
            uuid: "user-1",
            timestamp: "2026-03-26T16:29:54.800Z",
            message: { role: "user", content: "hi" },
          },
          {
            // No uuid: the importer must accept its stable fallback identity.
            type: "assistant",
            timestamp: "2026-03-26T16:29:55.500Z",
            message: {
              role: "assistant",
              model: "claude-opus-5",
              content: [
                { type: "text", text: "hello from Claude" },
                { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "pwd" } },
              ],
            },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
        "utf-8",
      );
      const localMessages = [
        { role: "user", content: "hi", timestamp: Date.parse("2026-03-26T16:29:54.900Z") },
        buildCliAggregate({
          text: "hello from Claude",
          timestamp: Date.parse("2026-03-26T16:29:56.000Z"),
        }),
      ];

      const result = resolveChatHistoryWithCliSessionImports({
        entry: {
          sessionId: "openclaw-session",
          updatedAt: Date.now(),
          cliSessionBindings: { "claude-cli": { sessionId } },
        },
        provider: "claude-cli",
        localMessages,
        homeDir,
      });

      expect(result.imported).toBe(true);
      expect(result.messages).toHaveLength(2);
      expect(result.messages.some(isCliAggregate)).toBe(false);
      expect(JSON.stringify(result.messages)).toContain("toolu_1");
    });
  });
});
/* oxlint-disable max-lines -- TODO: split this grandfathered oversized file. */
