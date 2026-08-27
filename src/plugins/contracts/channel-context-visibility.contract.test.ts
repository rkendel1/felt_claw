// Verifies channels whose runtime resolves supplemental context visibility accept the key.
import { describe, expect, it } from "vitest";
import { GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA } from "../../config/bundled-channel-config-metadata.generated.js";

/**
 * Channels whose own runtime calls resolveChannelContextVisibilityMode, so the
 * documented per-channel override in docs/channels/groups.md must validate.
 * Rejecting it refuses the whole config, not just the key.
 */
const CONTEXT_VISIBILITY_CHANNELS = ["feishu", "mattermost"] as const;

type JsonSchemaLike = {
  properties?: Record<string, unknown>;
  additionalProperties?: unknown;
};

function asSchema(value: unknown): JsonSchemaLike | undefined {
  return value && typeof value === "object" ? (value as JsonSchemaLike) : undefined;
}

/** A closed schema without the key is what makes config loading fail. */
function rejectsKey(schema: JsonSchemaLike | undefined, key: string): boolean {
  if (!schema || schema.additionalProperties !== false) {
    return false;
  }
  return !Object.hasOwn(schema.properties ?? {}, key);
}

function schemaFor(channelId: string): JsonSchemaLike | undefined {
  return asSchema(
    GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA.find((entry) => entry.channelId === channelId)
      ?.schema,
  );
}

describe("channel contextVisibility contract", () => {
  it.each(CONTEXT_VISIBILITY_CHANNELS)(
    "%s accepts channels.<id>.contextVisibility",
    (channelId) => {
      const schema = schemaFor(channelId);
      // A missing entry would make rejectsKey() return false and pass silently,
      // so require the generated schema to exist before asserting on it.
      expect(schema).toBeDefined();
      expect(rejectsKey(schema, "contextVisibility")).toBe(false);
    },
  );

  it.each(CONTEXT_VISIBILITY_CHANNELS)(
    "%s accepts channels.<id>.accounts.<account>.contextVisibility",
    (channelId) => {
      const schema = schemaFor(channelId);
      expect(schema).toBeDefined();
      // rejectsKey() answers false for a missing or open schema, so asserting on
      // it directly would pass without proving the account form accepts the key.
      // Require the envelope, its value schema, and a closed value schema first.
      const accounts = asSchema(schema?.properties?.accounts);
      expect(accounts, `${channelId} publishes no accounts envelope`).toBeDefined();
      const accountEntry = asSchema(accounts?.additionalProperties);
      expect(accountEntry, `${channelId} accounts envelope has no value schema`).toBeDefined();
      expect(
        accountEntry?.additionalProperties,
        `${channelId} account schema is open, so the key assertion proves nothing`,
      ).toBe(false);
      expect(rejectsKey(accountEntry, "contextVisibility")).toBe(false);
    },
  );
});
