// Shared assertion helpers for the split install-persistence test files
// (install-persistence.test.ts + install-persistence.config-gate.test.ts).
// Kept here instead of duplicated so both suites read mock-call args and
// runtime logs the same way.
import { expect } from "vitest";
import { pluginsCliRuntimeLogs } from "../cli/plugins-cli-test-helpers.js";

export function requireMockCallArg(
  mockFn: { mock: { calls: unknown[][] } },
  label: string,
  index = 0,
): Record<string, unknown> {
  const arg = mockFn.mock.calls[index]?.[0] as Record<string, unknown> | undefined;
  if (!arg) {
    throw new Error(`expected ${label} call #${index + 1}`);
  }
  return arg;
}

export function expectRuntimeLogIncludes(fragment: string) {
  expect(pluginsCliRuntimeLogs.join("\n")).toContain(fragment);
}

export const installWriteOptions = {
  assertConfigPathForWrite: () => {},
  expectedConfigPath: "/tmp/openclaw.json",
  ownedConfigPathForWrite: "/tmp/openclaw.json",
};
