import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveTavilyApiKey } from "./config.js";

function configWithApiKey(apiKey: unknown, extra?: Partial<OpenClawConfig>): OpenClawConfig {
  return {
    ...extra,
    plugins: {
      entries: {
        tavily: {
          config: {
            webSearch: {
              apiKey,
            },
          },
        },
      },
    },
  } as OpenClawConfig;
}

/** Write an exec secret provider script that speaks the resolver's JSON protocol. */
function writeExecProviderScript(value: string): { dir: string; scriptPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "tavily-exec-secret-"));
  const scriptPath = path.join(dir, "resolver.sh");
  writeFileSync(
    scriptPath,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "cat >/dev/null",
      `printf '{"protocolVersion":1,"values":{"TAVILY_API_KEY":"${value}"}}'`,
    ].join("\n"),
    { encoding: "utf8", mode: 0o700 },
  );
  chmodSync(scriptPath, 0o700);
  return { dir, scriptPath };
}

describe("resolveTavilyApiKey", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("falls back to process.env.TAVILY_API_KEY for a matching unresolved env SecretRef", async () => {
    vi.stubEnv("TAVILY_API_KEY", "dummy");

    await expect(
      resolveTavilyApiKey(
        configWithApiKey({
          source: "env",
          provider: "default",
          id: "TAVILY_API_KEY",
        }),
      ),
    ).resolves.toEqual({ apiKey: "dummy" });
  });

  it("allows a configured env provider when its allowlist includes TAVILY_API_KEY", async () => {
    vi.stubEnv("TAVILY_API_KEY", "dummy");

    await expect(
      resolveTavilyApiKey(
        configWithApiKey(
          {
            source: "env",
            provider: "managed-env",
            id: "TAVILY_API_KEY",
          },
          {
            secrets: {
              providers: {
                "managed-env": {
                  source: "env",
                  allowlist: ["TAVILY_API_KEY"],
                },
              },
            },
          } as Partial<OpenClawConfig>,
        ),
      ),
    ).resolves.toEqual({ apiKey: "dummy" });
  });

  it("resolves an exec SecretRef through its configured secret provider", async () => {
    // The ambient value differs from the provider value so a fallback cannot pass by accident.
    vi.stubEnv("TAVILY_API_KEY", "ambient-should-not-be-used");
    const { dir, scriptPath } = writeExecProviderScript("exec-resolved-key");

    try {
      await expect(
        resolveTavilyApiKey(
          configWithApiKey(
            {
              source: "exec",
              provider: "vault",
              id: "TAVILY_API_KEY",
            },
            {
              secrets: {
                providers: {
                  vault: {
                    source: "exec",
                    command: scriptPath,
                    jsonOnly: true,
                    timeoutMs: 20_000,
                    noOutputTimeoutMs: 10_000,
                  },
                },
              },
            } as Partial<OpenClawConfig>,
          ),
        ),
      ).resolves.toEqual({ apiKey: "exec-resolved-key" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "file SecretRef",
      apiKey: {
        source: "file",
        provider: "default",
        id: "/etc/secrets/tavily",
      },
    },
    {
      name: "exec SecretRef",
      apiKey: {
        source: "exec",
        provider: "default",
        id: "TAVILY_API_KEY",
      },
    },
    {
      name: "different env id",
      apiKey: {
        source: "env",
        provider: "default",
        id: "OTHER_API_KEY",
      },
    },
    {
      name: "env provider with a blocking allowlist",
      apiKey: {
        source: "env",
        provider: "managed-env",
        id: "TAVILY_API_KEY",
      },
      extra: {
        secrets: {
          providers: {
            "managed-env": {
              source: "env",
              allowlist: [],
            },
          },
        },
      } as Partial<OpenClawConfig>,
    },
  ])("does not fall back to process.env.TAVILY_API_KEY for $name", async ({ apiKey, extra }) => {
    vi.stubEnv("TAVILY_API_KEY", "dummy");

    const resolved = await resolveTavilyApiKey(configWithApiKey(apiKey, extra));
    expect(resolved.apiKey).toBeUndefined();
    expect(resolved.unresolvedRefReason).toBeTruthy();
  });
});
