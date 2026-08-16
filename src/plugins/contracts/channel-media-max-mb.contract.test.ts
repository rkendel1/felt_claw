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
 * the outbound path already consults. Channels that cannot deliver media do not
 * offer the key at all, so the set is derived from the schemas rather than a
 * hand-kept channel list.
 */
const mediaChannels = GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA.map(
  (entry) => entry.channelId,
).filter((channelId) => !rejectsKey(schemaFor(channelId), "mediaMaxMb"));

// Some media-capable channels are single-account and expose no accounts
// envelope, so there is no per-account scope to get wrong for them.
const accountScopedMediaChannels = mediaChannels.filter(
  (channelId) => accountSchemasOf(schemaFor(channelId)).length > 0,
);

describe("channel mediaMaxMb contract", () => {
  it("covers the media-capable bundled channels", () => {
    expect(mediaChannels.length).toBeGreaterThan(0);
    expect(accountScopedMediaChannels.length).toBeGreaterThan(0);
  });

  it("asserts against at least one closed account schema", () => {
    // rejectsKey answers false for an open schema too, so the suite is only
    // meaningful if some asserted account schema is actually closed.
    const closed = accountScopedMediaChannels.flatMap((channelId) =>
      accountSchemasOf(schemaFor(channelId)).filter(
        (account) => account.additionalProperties === false,
      ),
    );
    expect(closed.length).toBeGreaterThan(0);
  });

  it.each(accountScopedMediaChannels)(
    "%s accepts channels.<id>.accounts.<account>.mediaMaxMb",
    (channelId) => {
      for (const account of accountSchemasOf(schemaFor(channelId))) {
        // An intentionally open account schema (matrix) already accepts the
        // key; only a closed one has to declare it.
        if (account.additionalProperties !== false) {
          continue;
        }
        expect(rejectsKey(account, "mediaMaxMb")).toBe(false);
      }
    },
  );
});
