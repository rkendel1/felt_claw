import { describe, expect, it, vi } from "vitest";
import {
  bindSourceFinalizationPrivateOptions,
  readSourceFinalizationPrivateOptions,
} from "./source-finalization-private.js";

describe("source finalization private carrier", () => {
  it("survives enumerable object spreads without exposing public string keys", () => {
    const gate = vi.fn(async () => ({ action: "continue" as const }));
    const bound = bindSourceFinalizationPrivateOptions(
      { sourceReplyDeliveryMode: "automatic" as const },
      {
        onBeforeAgentFinalize: gate,
        deferSourceMessageToolDelivery: true,
        retainQueuedSourceReplyDelivery: true,
      },
    );
    const spreadTwice = { ...bound, disableBlockStreaming: true };

    expect(readSourceFinalizationPrivateOptions(spreadTwice)).toEqual({
      onBeforeAgentFinalize: gate,
      deferSourceMessageToolDelivery: true,
      retainQueuedSourceReplyDelivery: true,
    });
    expect(Object.keys(spreadTwice)).not.toEqual(
      expect.arrayContaining([
        "onBeforeAgentFinalize",
        "deferSourceMessageToolDelivery",
        "retainQueuedSourceReplyDelivery",
      ]),
    );
  });

  it("rejects fabricated carrier tokens", () => {
    const fabricated = {
      [Symbol.for("openclaw.sourceFinalizationPrivateCarrier")]: {},
    };
    expect(readSourceFinalizationPrivateOptions(fabricated)).toBeUndefined();
    expect(readSourceFinalizationPrivateOptions({})).toBeUndefined();
  });
});
