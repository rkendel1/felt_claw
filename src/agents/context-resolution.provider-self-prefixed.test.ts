// Regression coverage for #116010: gateway-routed refs arrive provider-self-prefixed
// (`kilocode/kilo-auto/balanced` under provider `kilocode`) while config keys the bare
// id, so the configured context budget missed and sessions silently fell back to the
// provider's discovered window. These tests also pin the lookup precedence the
// self-prefixed spelling must not disturb.
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveContextTokensForModelFromCache } from "./context-resolution.js";

const DISCOVERED_WINDOW = 128_000;
const CONFIGURED_TOKENS = 900_000;

type ModelEntry = { id: string; contextTokens?: number };

function configWith(providerId: string, providerEntry: { models?: ModelEntry[] }): OpenClawConfig {
  return { models: { providers: { [providerId]: providerEntry } } } as unknown as OpenClawConfig;
}

// Mirrors the runtime shape: the gateway's catalog only knows the provider default
// window, which is exactly what used to win when the configured lookup missed.
function resolve(params: {
  cfg?: OpenClawConfig;
  provider: string;
  model: string;
  modelProvider?: string;
}) {
  return resolveContextTokensForModelFromCache(
    params,
    () => undefined,
    () => DISCOVERED_WINDOW,
  );
}

describe("resolveContextTokensForModelFromCache - provider-self-prefixed refs", () => {
  it("resolves configured contextTokens when the ref repeats its provider prefix", () => {
    const cfg = configWith("kilocode", {
      models: [{ id: "kilo-auto/balanced", contextTokens: CONFIGURED_TOKENS }],
    });

    expect(resolve({ cfg, provider: "kilocode", model: "kilocode/kilo-auto/balanced" })).toBe(
      CONFIGURED_TOKENS,
    );
  });

  it("still resolves when the ref is not self-prefixed", () => {
    const cfg = configWith("kilocode", {
      models: [{ id: "kilo-auto/balanced", contextTokens: CONFIGURED_TOKENS }],
    });

    expect(resolve({ cfg, provider: "kilocode", model: "kilo-auto/balanced" })).toBe(
      CONFIGURED_TOKENS,
    );
  });

  it("prefers the provider-qualified entry over the bare-id entry", () => {
    // Precedence guard: an author who keyed the fully qualified id must keep
    // winning over a bare entry for the same model.
    const cfg = configWith("kilocode", {
      models: [
        { id: "kilo-auto/balanced", contextTokens: 111_000 },
        { id: "kilocode/kilo-auto/balanced", contextTokens: CONFIGURED_TOKENS },
      ],
    });

    expect(resolve({ cfg, provider: "kilocode", model: "kilocode/kilo-auto/balanced" })).toBe(
      CONFIGURED_TOKENS,
    );
  });

  it("resolves a self-prefixed ref through the canonical provider", () => {
    // The canonical-provider pass used to carry its own stripped-id retry; the
    // shared spelling match has to keep that route working.
    const cfg = configWith("anthropic", {
      models: [{ id: "claude-sonnet-5", contextTokens: 400_000 }],
    });

    expect(
      resolve({
        cfg,
        provider: "gateway-proxy",
        modelProvider: "anthropic",
        model: "anthropic/claude-sonnet-5",
      }),
    ).toBe(400_000);
  });

  it("does not strip a prefix belonging to a different provider", () => {
    // `openrouter/...` under provider `kilocode` is a real cross-provider ref, not a
    // self-prefix - stripping it would let one provider inherit another's config.
    const cfg = configWith("kilocode", {
      models: [{ id: "anthropic/claude-sonnet-5", contextTokens: CONFIGURED_TOKENS }],
    });

    expect(
      resolve({ cfg, provider: "kilocode", model: "openrouter/anthropic/claude-sonnet-5" }),
    ).toBe(DISCOVERED_WINDOW);
  });

  it("falls back to the discovered window when nothing is configured", () => {
    const cfg = configWith("kilocode", { models: [] });

    expect(resolve({ cfg, provider: "kilocode", model: "kilocode/kilo-auto/balanced" })).toBe(
      DISCOVERED_WINDOW,
    );
  });
});
