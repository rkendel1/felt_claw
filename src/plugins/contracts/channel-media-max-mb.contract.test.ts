// Verifies channels that offer mediaMaxMb offer it at both scopes.
import { describe, expect, it } from "vitest";
import { GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA } from "../../config/bundled-channel-config-metadata.generated.js";

type JsonSchemaLike = {
  properties?: Record<string, unknown>;
  additionalProperties?: unknown;
  anyOf?: unknown[];
  oneOf?: unknown[];
  allOf?: unknown[];
};

function asSchema(value: unknown): JsonSchemaLike | undefined {
  return value && typeof value === "object" ? (value as JsonSchemaLike) : undefined;
}

/**
 * A closed schema without the key refuses the whole config. Composed schemas
 * must be walked: a union accepts when any alternative accepts, while allOf is
 * an intersection where one closed component still refuses the key.
 */
function rejectsKey(schema: JsonSchemaLike | undefined, key: string): boolean {
  if (!schema) {
    return false;
  }
  const alternatives = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alternatives) && alternatives.length > 0) {
    return alternatives.every((branch) => rejectsKey(asSchema(branch), key));
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    return schema.allOf.some((branch) => rejectsKey(asSchema(branch), key));
  }
  if (schema.additionalProperties !== false) {
    return false;
  }
  return !Object.hasOwn(schema.properties ?? {}, key);
}

/** Account schemas across every alternative, so unions are not skipped. */
function accountSchemasOf(schema: JsonSchemaLike | undefined): JsonSchemaLike[] {
  if (!schema) {
    return [];
  }
  const alternatives = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alternatives) && alternatives.length > 0) {
    return alternatives.flatMap((branch) => accountSchemasOf(asSchema(branch)));
  }
  const account = asSchema(asSchema(schema.properties?.accounts)?.additionalProperties);
  return account ? [account] : [];
}

function schemaFor(channelId: string): JsonSchemaLike | undefined {
  return asSchema(
    GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA.find((entry) => entry.channelId === channelId)
      ?.schema,
  );
}

/**
 * resolveChannelAccountMediaMaxMb reads channels.<id>.mediaMaxMb and the
 * per-account form straight off raw channel config, so a channel that offers
 * the cap at one scope but rejects it at the other breaks a documented setting
 * the outbound path already consults.
 *
 * The expected set is anchored to media capability, not to the field itself: a
 * set derived from "schemas that accept mediaMaxMb" would let a supported
 * channel silently drop the key and disappear from the table instead of failing.
 * These five cannot deliver media (Nostr and Reef declare `media: false`; A2A,
 * Buzz and Raft ship no `sendMedia`), so they intentionally do not offer the cap.
 */
const NON_MEDIA_CHANNELS = new Set(["a2a", "buzz", "nostr", "raft", "reef"]);

const mediaChannels = GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA.map(
  (entry) => entry.channelId,
).filter((channelId) => !NON_MEDIA_CHANNELS.has(channelId));

describe("channel mediaMaxMb contract", () => {
  it("covers the media-capable bundled channels", () => {
    expect(mediaChannels.length).toBeGreaterThan(0);
  });

  it.each(mediaChannels)("%s accepts channels.<id>.mediaMaxMb", (channelId) => {
    expect(rejectsKey(schemaFor(channelId), "mediaMaxMb")).toBe(false);
  });

  it.each(mediaChannels)("%s accepts channels.<id>.accounts.<account>.mediaMaxMb", (channelId) => {
    for (const account of accountSchemasOf(schemaFor(channelId))) {
      // rejectsKey answers false for an open schema too, so acceptance only
      // proves something once the account schema is closed. Matrix keeps its
      // account schema open on purpose and already accepts the key.
      if (account.additionalProperties !== false) {
        continue;
      }
      expect(rejectsKey(account, "mediaMaxMb")).toBe(false);
    }
  });

  it.each([...NON_MEDIA_CHANNELS])("%s does not offer a cap it cannot apply", (channelId) => {
    const schema = schemaFor(channelId);
    // An open root would accept the key without declaring it, so the rejection
    // below only means anything once the root is closed.
    expect(schema?.additionalProperties).toBe(false);
    expect(rejectsKey(schema, "mediaMaxMb")).toBe(true);
  });
});
