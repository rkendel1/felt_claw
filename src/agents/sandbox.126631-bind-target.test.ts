// Regression coverage for https://github.com/openclaw/openclaw/issues/126631:
// the materialized skills bind-target backing path must be aligned to the
// effective container user (nonfatally, symlink-safe, container-backend only).
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { SkillUsagePath } from "../skills/types.js";
import { registerSandboxBackend } from "./sandbox/backend.js";
import { resolveSandboxContext } from "./sandbox/context.js";
import { resolveEffectiveDockerUser } from "./sandbox/docker-user.js";

type SandboxConfig = NonNullable<
  NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>["sandbox"]
>;

const updateRegistryMock = vi.hoisted(() => vi.fn());
const readRegisteredSandboxRuntimeIdsMock = vi.hoisted(() => vi.fn(async () => [] as string[]));
const syncSkillsToWorkspaceMock = vi.hoisted(() =>
  vi.fn<() => Promise<SkillUsagePath[]>>(async () => []),
);
const ensureSandboxBrowserMock = vi.hoisted(() => vi.fn(async () => null));
const resolveNodeExecEligibilityMock = vi.hoisted(() => vi.fn(() => ({ canExec: false })));
const browserControlAuthMock = vi.hoisted(() => ({
  ensureBrowserControlAuth: vi.fn(async () => ({ auth: { token: "test-browser-token" } })),
  resolveBrowserControlAuth: vi.fn(() => ({ token: "test-browser-token" })),
}));
const browserProfilesMock = vi.hoisted(() => ({
  DEFAULT_BROWSER_EVALUATE_ENABLED: true,
  resolveBrowserConfig: vi.fn(() => ({
    evaluateEnabled: true,
    ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
  })),
}));
const containerEngineMocks = vi.hoisted(() => ({ resolvePodmanSandboxRuntimeInfo: vi.fn() }));

vi.mock("./sandbox/registry.js", () => ({
  readRegisteredSandboxRuntimeIds: readRegisteredSandboxRuntimeIdsMock,
  updateRegistry: updateRegistryMock,
}));
vi.mock("./sandbox/browser.js", () => ({ ensureSandboxBrowser: ensureSandboxBrowserMock }));
vi.mock("../plugin-sdk/browser-control-auth.js", () => browserControlAuthMock);
vi.mock("../plugin-sdk/browser-profiles.js", () => browserProfilesMock);
vi.mock("./sandbox/docker.js", async () => {
  const actual = await vi.importActual<typeof import("./sandbox/docker.js")>("./sandbox/docker.js");
  return {
    ...actual,
    resolvePodmanSandboxRuntimeInfo: containerEngineMocks.resolvePodmanSandboxRuntimeInfo,
  };
});
vi.mock("./exec-defaults.js", () => ({
  resolveNodeExecEligibility: resolveNodeExecEligibilityMock,
}));
vi.mock("../skills/runtime/remote.js", () => ({
  getRemoteSkillEligibility: vi.fn(() => ({ note: "test-remote" })),
}));
vi.mock("../skills/loading/workspace-skill-sync.runtime.js", () => ({
  syncWorkspaceSkills: syncSkillsToWorkspaceMock,
}));

let sandboxFixtureRoot = "";
let sandboxFixtureCount = 0;

async function createSandboxFixtureDir(prefix: string): Promise<string> {
  const dir = path.join(sandboxFixtureRoot, `${prefix}-${sandboxFixtureCount++}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

// The descriptor-rooted provisioning is Linux-only (/proc/self/fd); the
// ownership/dir-asserting tests are gated so they skip (not fail) on non-Linux.
const itLinux = process.platform === "linux" ? it : it.skip;

function dockerBackendFactory() {
  return vi.fn(async () => ({
    id: "docker",
    runtimeId: "docker-runtime",
    runtimeLabel: "Docker Runtime",
    workdir: "/workspace",
    buildExecSpec: async () => ({
      argv: ["docker", "exec"],
      env: process.env,
      stdinMode: "pipe-closed" as const,
    }),
    runShellCommand: async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }),
  }));
}

function podmanBackendFactory() {
  return vi.fn(async () => ({
    id: "podman",
    runtimeId: "podman-runtime",
    runtimeLabel: "Podman Runtime",
    workdir: "/workspace",
    buildExecSpec: async () => ({
      argv: ["podman", "exec"],
      env: process.env,
      stdinMode: "pipe-closed" as const,
    }),
    runShellCommand: async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }),
  }));
}

function rwSandboxCfg(
  workspaceDir: string,
  overrides: {
    backend?: string;
    scope?: "agent" | "session" | "shared";
    dockerUser?: string;
    ssh?: SandboxConfig["ssh"];
  } = {},
): OpenClawConfig {
  const sandbox: SandboxConfig = {
    mode: "all",
    backend: overrides.backend ?? "docker",
    scope: overrides.scope ?? "session",
    workspaceAccess: "rw",
    prune: { idleHours: 0, maxAgeDays: 0 },
    workspaceRoot: path.join(workspaceDir, ".openclaw", "sandboxes"),
  };
  if (overrides.dockerUser) {
    sandbox.docker = { ...sandbox.docker, user: overrides.dockerUser, image: "img" };
  }
  if (overrides.ssh) {
    sandbox.ssh = overrides.ssh;
  }
  return { agents: { defaults: { sandbox } } };
}

beforeAll(async () => {
  sandboxFixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-126631-"));
});

afterAll(async () => {
  await fs.rm(sandboxFixtureRoot, { recursive: true, force: true });
});

describe("sandbox bind-target ownership (#126631)", () => {
  itLinux(
    "aligns the materialized skills bind target to the effective container user",
    async () => {
      // rw writable mount maps workspaceDir -> workdir, so the container bind target
      // /<workdir>/.openclaw/sandbox-skills/skills is backed by host
      // workspaceDir/.openclaw/sandbox-skills/skills; align it to the resolved
      // effective docker.user before the backend creates the container.
      syncSkillsToWorkspaceMock.mockClear();
      const workspaceDir = await createSandboxFixtureDir("workspace-mount-dest");
      const restore = registerSandboxBackend("docker", dockerBackendFactory());
      try {
        const result = await resolveSandboxContext({
          config: rwSandboxCfg(workspaceDir),
          sessionKey: "agent:main:mount-dest",
          workspaceDir,
        });
        expect(result?.backendId).toBe("docker");
        const owner = await fs.stat(workspaceDir);
        const skillsRoot = path.join(workspaceDir, ".openclaw", "sandbox-skills");
        for (const segment of [skillsRoot, path.join(skillsRoot, "skills")]) {
          const s = await fs.stat(segment);
          expect(s.isDirectory()).toBe(true);
          expect(s.uid).toBe(owner.uid);
          expect(s.gid).toBe(owner.gid);
        }
        // The caller's project root is never chowned by the helper.
        expect((await fs.stat(workspaceDir)).uid).toBe(owner.uid);
      } finally {
        restore();
      }
    },
    15_000,
  );

  it("keeps each writable workspace's bind-target backing path independent under shared scope", async () => {
    // rw writable mount is per-caller (workspaceDir = agentWorkspaceDir), so each
    // caller's backing path is its own; a later caller must not clobber another.
    syncSkillsToWorkspaceMock.mockClear();
    const workspaceA = await createSandboxFixtureDir("workspace-shared-a");
    const workspaceB = await createSandboxFixtureDir("workspace-shared-b");
    const restore = registerSandboxBackend("docker", dockerBackendFactory());
    try {
      await resolveSandboxContext({
        config: rwSandboxCfg(workspaceA, { scope: "shared" }),
        sessionKey: "agent:main:shared-a",
        workspaceDir: workspaceA,
      });
      await resolveSandboxContext({
        config: rwSandboxCfg(workspaceB, { scope: "shared" }),
        sessionKey: "agent:main:shared-b",
        workspaceDir: workspaceB,
      });
      for (const workspace of [workspaceA, workspaceB]) {
        const owner = await fs.stat(workspace);
        const s = await fs.stat(path.join(workspace, ".openclaw", "sandbox-skills", "skills"));
        expect(s.isDirectory()).toBe(true);
        expect(s.uid).toBe(owner.uid);
        expect(s.gid).toBe(owner.gid);
      }
    } finally {
      restore();
    }
  }, 15_000);

  itLinux(
    "does not follow a symlinked .openclaw ancestor when aligning the bind target",
    async () => {
      // Security boundary: a writable workspace must not redirect the
      // Gateway-privileged ownership walk outside the workspace via a symlinked
      // .openclaw ancestor. The helper refuses to create or chown beneath it.
      syncSkillsToWorkspaceMock.mockClear();
      const workspaceDir = await createSandboxFixtureDir("workspace-symlink");
      const outsideDir = await createSandboxFixtureDir("workspace-symlink-outside");
      await fs.mkdir(path.join(workspaceDir, ".openclaw"));
      await fs.symlink(outsideDir, path.join(workspaceDir, ".openclaw", "sandbox-skills"), "dir");
      const restore = registerSandboxBackend("docker", dockerBackendFactory());
      try {
        await resolveSandboxContext({
          config: rwSandboxCfg(workspaceDir, { dockerUser: "1000:1000" }),
          sessionKey: "agent:main:symlink",
          workspaceDir,
        });
        // The symlink is left intact and the outside target is never created/chowned.
        const afterStat = await fs.lstat(path.join(workspaceDir, ".openclaw", "sandbox-skills"));
        expect(afterStat.isSymbolicLink()).toBe(true);
        expect(
          await fs
            .access(path.join(outsideDir, "skills"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
      } finally {
        restore();
      }
    },
    15_000,
  );

  it("does not provision a local bind target for the SSH backend", async () => {
    // Backend gating: SSH copies the workspace remotely; the helper must not
    // create or chmod a local workspace path for non-container backends.
    syncSkillsToWorkspaceMock.mockClear();
    const workspaceDir = await createSandboxFixtureDir("workspace-ssh-backend");
    const backendFactory = vi.fn(async () => ({
      id: "ssh",
      runtimeId: "ssh-runtime",
      runtimeLabel: "SSH Runtime",
      workdir: "/remote/workspace",
      buildExecSpec: async () => ({
        argv: ["ssh"],
        env: process.env,
        stdinMode: "pipe-closed" as const,
      }),
      runShellCommand: async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }),
    }));
    const restore = registerSandboxBackend("ssh", backendFactory);
    try {
      await resolveSandboxContext({
        config: rwSandboxCfg(workspaceDir, {
          backend: "ssh",
          ssh: { target: "ssh.example.test", workspaceRoot: "/remote/openclaw" },
        }),
        sessionKey: "agent:main:ssh-backend",
        workspaceDir,
      });
      expect(
        await fs
          .access(path.join(workspaceDir, ".openclaw", "sandbox-skills"))
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
    } finally {
      restore();
    }
  }, 15_000);

  itLinux(
    "handles the UID-only docker.user form (gid preserved)",
    async () => {
      // #126631 compatibility: docker.user supports the UID-only form ("1000");
      // a missing gid must preserve the entry's existing gid on lchown. Use the
      // process's own uid so lchown to it is permitted on any runner (a non-root
      // process cannot lchown to a different uid).
      syncSkillsToWorkspaceMock.mockClear();
      const workspaceDir = await createSandboxFixtureDir("workspace-uid-only");
      const ownUid = process.getuid?.() ?? 0;
      const restore = registerSandboxBackend("docker", dockerBackendFactory());
      try {
        await resolveSandboxContext({
          config: rwSandboxCfg(workspaceDir, { dockerUser: String(ownUid) }),
          sessionKey: "agent:main:uid-only",
          workspaceDir,
        });
        const owner = await fs.stat(workspaceDir);
        const s = await fs.stat(path.join(workspaceDir, ".openclaw", "sandbox-skills", "skills"));
        expect(s.isDirectory()).toBe(true);
        expect(s.uid).toBe(ownUid);
        // gid preserved (== workspace owner gid, since the entry was created by this process).
        expect(s.gid).toBe(owner.gid);
      } finally {
        restore();
      }
    },
    15_000,
  );

  itLinux(
    "makes the bind target world-traversable for a named docker.user",
    async () => {
      // #126631 compatibility: a non-numeric docker.user (e.g. "node") is passed
      // through to Docker; the host can't resolve it to a uid, so the created
      // entries are made world-traversable (0755) via the no-follow fd.
      syncSkillsToWorkspaceMock.mockClear();
      const workspaceDir = await createSandboxFixtureDir("workspace-named-user");
      const restore = registerSandboxBackend("docker", dockerBackendFactory());
      try {
        await resolveSandboxContext({
          config: rwSandboxCfg(workspaceDir, { dockerUser: "node" }),
          sessionKey: "agent:main:named-user",
          workspaceDir,
        });
        const s = await fs.stat(path.join(workspaceDir, ".openclaw", "sandbox-skills", "skills"));
        expect(s.isDirectory()).toBe(true);
        expect(s.mode & 0o777).toBe(0o755);
      } finally {
        restore();
      }
    },
    15_000,
  );

  itLinux(
    "treats a numeric-prefixed named docker.user as named, not as a uid",
    async () => {
      // P2 regression: "1000node" must NOT be parsed as UID 1000 (the old
      // Number.parseInt prefix-match did). It is a named user, so the created
      // entries are made world-traversable (0755) and never fchown'd to 1000.
      syncSkillsToWorkspaceMock.mockClear();
      const workspaceDir = await createSandboxFixtureDir("workspace-numeric-prefix-name");
      const restore = registerSandboxBackend("docker", dockerBackendFactory());
      try {
        await resolveSandboxContext({
          config: rwSandboxCfg(workspaceDir, { dockerUser: "1000node" }),
          sessionKey: "agent:main:numeric-prefix-name",
          workspaceDir,
        });
        const s = await fs.stat(path.join(workspaceDir, ".openclaw", "sandbox-skills", "skills"));
        expect(s.isDirectory()).toBe(true);
        // Named-user branch sets mode 0755 (the numeric branch would fchown, not
        // fchmod). The deterministic proof that "1000node" is not UID 1000 is
        // the resolveEffectiveDockerUser unit test below.
        expect(s.mode & 0o777).toBe(0o755);
      } finally {
        restore();
      }
    },
    15_000,
  );

  itLinux(
    "preserves host ownership for rootless Podman (keep-id)",
    async () => {
      // P1 regression: rootless Podman maps the host user into the container via
      // keep-id, so the host bind target must stay owned by the host user (the
      // process uid), not the literal container docker.user. dockerUser
      // "2000:2000" must NOT chown the bind target to uid 2000; it stays owned
      // by the process (the host user keep-id maps into the container).
      syncSkillsToWorkspaceMock.mockClear();
      const workspaceDir = await createSandboxFixtureDir("workspace-rootless-podman");
      const restore = registerSandboxBackend("podman", podmanBackendFactory());
      try {
        await resolveSandboxContext({
          config: rwSandboxCfg(workspaceDir, { backend: "podman", dockerUser: "2000:2000" }),
          sessionKey: "agent:main:rootless-podman",
          workspaceDir,
        });
        const s = await fs.stat(path.join(workspaceDir, ".openclaw", "sandbox-skills", "skills"));
        expect(s.isDirectory()).toBe(true);
        // fchown to the literal container uid 2000 is not permitted for a non-root
        // host user, so the walk falls back to fchmod 0755 (traversable under any
        // keep-id mapping); the entry stays owned by the host process, not uid 2000.
        expect(s.mode & 0o777).toBe(0o755);
        expect(s.uid).not.toBe(2000);
      } finally {
        restore();
      }
    },
    15_000,
  );

  itLinux(
    "does not follow a symlinked .openclaw intermediate ancestor",
    async () => {
      // P1 regression: the walk must refuse when an INTERMEDIATE ancestor
      // (here ".openclaw" itself, not the leaf) is a symlink to an outside dir,
      // so the privileged mkdir/chown never escapes the workspace. The existing
      // symlink test covers a symlinked leaf; this covers a symlinked parent.
      syncSkillsToWorkspaceMock.mockClear();
      const workspaceDir = await createSandboxFixtureDir("workspace-symlink-ancestor");
      const outsideDir = await createSandboxFixtureDir("workspace-symlink-ancestor-outside");
      await fs.symlink(outsideDir, path.join(workspaceDir, ".openclaw"), "dir");
      const restore = registerSandboxBackend("docker", dockerBackendFactory());
      try {
        await resolveSandboxContext({
          config: rwSandboxCfg(workspaceDir, { dockerUser: "1000:1000" }),
          sessionKey: "agent:main:symlink-ancestor",
          workspaceDir,
        });
        // The symlink is left intact and nothing is created or owned beneath the
        // outside target.
        const afterStat = await fs.lstat(path.join(workspaceDir, ".openclaw"));
        expect(afterStat.isSymbolicLink()).toBe(true);
        expect(
          await fs
            .access(path.join(outsideDir, "sandbox-skills"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        expect(
          await fs
            .access(path.join(outsideDir, "skills"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
      } finally {
        restore();
      }
    },
    15_000,
  );
});

describe("resolveEffectiveDockerUser (#126631 P2)", () => {
  it("parses the UID-only form", () => {
    expect(resolveEffectiveDockerUser("1000")).toEqual({ uid: 1000, gid: -1 });
  });

  it("parses the UID:GID form", () => {
    expect(resolveEffectiveDockerUser("2000:2000")).toEqual({ uid: 2000, gid: 2000 });
  });

  it("rejects a numeric-prefixed named user", () => {
    // P2: "1000node" must be null (named), not UID 1000.
    expect(resolveEffectiveDockerUser("1000node")).toBeNull();
  });

  it("rejects a pure named user", () => {
    expect(resolveEffectiveDockerUser("node")).toBeNull();
  });

  it("rejects an empty / missing user", () => {
    expect(resolveEffectiveDockerUser("")).toBeNull();
    expect(resolveEffectiveDockerUser(undefined)).toBeNull();
    expect(resolveEffectiveDockerUser("   ")).toBeNull();
  });

  it("rejects malformed colon forms", () => {
    expect(resolveEffectiveDockerUser(":1000")).toBeNull();
    expect(resolveEffectiveDockerUser("1000:")).toBeNull();
    expect(resolveEffectiveDockerUser("1000:1000:1000")).toBeNull();
  });

  it("rejects a numeric user with a named gid", () => {
    expect(resolveEffectiveDockerUser("1000:node")).toBeNull();
  });

  it("trims surrounding whitespace", () => {
    expect(resolveEffectiveDockerUser("  1000:1000  ")).toEqual({ uid: 1000, gid: 1000 });
  });
});
