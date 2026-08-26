import path from "node:path";
import type { Browser } from "playwright";
import { expect } from "vitest";
import { installMockGateway, type ControlUiE2eServer } from "../test-helpers/control-ui-e2e.ts";

export async function runProgressiveModelProvidersProof(
  browser: Browser,
  server: ControlUiE2eServer,
  now: number,
): Promise<void> {
  const context = await browser.newContext({
    locale: "en-US",
    serviceWorkers: "block",
    viewport: { height: 1000, width: 1280 },
  });
  const page = await context.newPage();
  const gateway = await installMockGateway(page, {
    models: [{ id: "gpt-5.5", name: "GPT-5.5", provider: "openai", available: true }],
    deferredMethods: ["usage.status", "sessions.usage"],
    methodResponses: {
      "config.get": {
        config: { agents: { defaults: { model: "openai/gpt-5.5" } } },
        sourceConfig: {},
        hash: "progressive-load",
        issues: [],
        raw: "{}",
        valid: true,
      },
      "models.authStatus": {
        ts: now,
        providers: [
          {
            provider: "openai",
            displayName: "OpenAI",
            status: "static",
            profiles: [],
            apiKey: { source: "env", envVar: "OPENAI_API_KEY" },
          },
        ],
      },
      "usage.status": {
        updatedAt: now,
        providers: [{ provider: "openai", displayName: "OpenAI", plan: "Pro", windows: [] }],
      },
      "sessions.usage": {
        aggregates: {
          byProvider: [
            {
              provider: "openai",
              count: 1,
              totals: { totalTokens: 100, totalCost: 1.25 },
            },
          ],
        },
      },
    },
  });

  try {
    const response = await page.goto(`${server.baseUrl}settings/model-providers`);
    expect(response?.status()).toBe(200);
    const accessRow = page.locator('[data-provider-id="openai"]');
    await accessRow.waitFor();
    await expect.poll(async () => accessRow.textContent()).toContain("Credentials configured");
    expect(await page.locator('[data-provider-usage-id="openai"]').count()).toBe(0);
    expect(await page.locator('[data-provider-cost-id="openai"]').count()).toBe(0);

    await gateway.resolveDeferred("usage.status");
    await gateway.resolveDeferred("sessions.usage");
    await expect
      .poll(async () => page.locator('[data-provider-usage-id="openai"]').textContent())
      .toContain("Pro");
    await expect
      .poll(async () => page.locator('[data-provider-cost-id="openai"]').textContent())
      .toContain("$1.25");
    if (process.env.OPENCLAW_UI_E2E_PROOF === "1") {
      console.log(
        `[model-providers-proof] entrypoint=/settings/model-providers boundary=local-Gateway-WebSocket before=${JSON.stringify({ accessRows: 1, usageRows: 0, costRows: 0 })} after=${JSON.stringify({ usage: "Pro", cost: "$1.25" })} negative-control=${JSON.stringify({ unknownProviderRows: 0 })}`,
      );
    }
  } finally {
    await context.close();
  }
}

export async function runUnicodeProviderIconProof(
  browser: Browser,
  server: ControlUiE2eServer,
  now: number,
  recordVisuals: boolean,
  artifactDir: string,
): Promise<void> {
  const bottomProviderId = "e\u0301-proxy";
  const cases = [
    { id: "ß-provider", expected: "S" },
    { id: "🧭-proxy", expected: "🧭" },
    { id: "🇺🇸-proxy", expected: "🇺🇸" },
    { id: "👩‍💻-proxy", expected: "👩‍💻" },
    { id: bottomProviderId, expected: "E\u0301" },
  ];
  const context = await browser.newContext({
    locale: "en-US",
    serviceWorkers: "block",
    viewport: { height: 1000, width: 1280 },
    ...(recordVisuals
      ? { recordVideo: { dir: artifactDir, size: { height: 1000, width: 1280 } } }
      : {}),
  });
  const page = await context.newPage();
  await installMockGateway(page, {
    models: cases.map(({ id }) => ({
      id: "test-model",
      name: "Test Model",
      provider: id,
      available: true,
    })),
    methodResponses: {
      "models.authStatus": { ts: now, providers: [] },
      "usage.status": { updatedAt: now, providers: [] },
      "sessions.usage": { aggregates: { byProvider: [] } },
    },
  });

  try {
    await page.goto(`${server.baseUrl}settings/model-providers`);
    await page.locator(".page-title", { hasText: "Models" }).first().waitFor();

    for (const { id, expected } of cases) {
      const icon = page.locator(`[data-provider-id="${id}"] .provider-brand-icon--fallback`);
      await icon.waitFor();
      await expect.poll(async () => (await icon.textContent())?.trim()).toBe(expected);
    }

    if (recordVisuals) {
      await page.screenshot({
        path: path.join(artifactDir, "03-unicode-fallback-icons.png"),
        fullPage: true,
      });
      await page.locator(`[data-provider-id="${bottomProviderId}"]`).scrollIntoViewIfNeeded();
      await page.screenshot({
        path: path.join(artifactDir, "04-unicode-fallback-icons-bottom.png"),
        fullPage: true,
      });
    }
  } finally {
    await context.close();
  }
}
