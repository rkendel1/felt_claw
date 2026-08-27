// Tests reset/new session authorization across owner-enforcing and non-enforcing channel plugins.
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import type { MsgContext } from "../templating.js";
import { isResetAuthorizedForContext } from "./reset-authorization.js";

afterEach(() => {
  resetPluginRuntimeStateForTest();
});

describe("isResetAuthorizedForContext", () => {
  it("allows a channel-authorized non-owner sender to reset on a non-owner-enforcing channel", () => {
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "feishu",
          source: "test",
          plugin: createChannelTestPluginBase({ id: "feishu", label: "Feishu" }),
        },
      ]),
    );

    const cfg = {
      channels: { feishu: { allowFrom: ["*"] } },
      commands: { ownerAllowFrom: ["operator"] },
    } as OpenClawConfig;
    const ctx = {
      Provider: "feishu",
      Surface: "feishu",
      ChatType: "direct",
      From: "feishu:non-owner",
      SenderId: "non-owner",
    } as MsgContext;

    const authorized = isResetAuthorizedForContext({ ctx, cfg, commandAuthorized: true });

    expect(authorized).toBe(true);
  });

  it("denies a channel-admitted sender excluded by a configured commands.allowFrom", () => {
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "feishu",
          source: "test",
          plugin: createChannelTestPluginBase({ id: "feishu", label: "Feishu" }),
        },
      ]),
    );

    const cfg = {
      channels: { feishu: { allowFrom: ["*"] } },
      commands: { allowFrom: { feishu: ["operator"] } },
    } as OpenClawConfig;
    const ctx = {
      Provider: "feishu",
      Surface: "feishu",
      ChatType: "direct",
      From: "feishu:non-owner",
      SenderId: "non-owner",
    } as MsgContext;

    const authorized = isResetAuthorizedForContext({ ctx, cfg, commandAuthorized: true });

    expect(authorized).toBe(false);
  });

  it("still requires owner status on a channel that sets enforceOwnerForCommands", () => {
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "whatsapp",
          source: "test",
          plugin: {
            ...createChannelTestPluginBase({ id: "whatsapp", label: "WhatsApp" }),
            commands: { enforceOwnerForCommands: true },
          },
        },
      ]),
    );

    const cfg = {
      channels: { whatsapp: { allowFrom: ["*"] } },
      commands: { ownerAllowFrom: ["operator"] },
    } as OpenClawConfig;
    const ctx = {
      Provider: "whatsapp",
      Surface: "whatsapp",
      ChatType: "direct",
      From: "whatsapp:non-owner",
      SenderId: "non-owner",
    } as MsgContext;

    const authorized = isResetAuthorizedForContext({ ctx, cfg, commandAuthorized: true });

    expect(authorized).toBe(false);
  });
});
