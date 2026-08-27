/**
 * Sandbox context resolver.
 *
 * Prepares workspace layout, backend handle, filesystem bridge, browser bridge, and registry state for one run.
 */
import { closeSync, constants, fchownSync, fchmodSync, mkdirSync, openSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  ensureBrowserControlAuth,
  resolveBrowserControlAuth,
} from "../../plugin-sdk/browser-control-auth.js";
import {
  DEFAULT_BROWSER_EVALUATE_ENABLED,
  resolveBrowserConfig,
} from "../../plugin-sdk/browser-profiles.js";
import { defaultRuntime } from "../../runtime.js";
import { createLazyRuntimeNamedExport } from "../../shared/lazy-runtime.js";
import type { SkillEligibilityContext, SkillSnapshot, SkillUsagePath } from "../../skills/types.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import { getSandboxBackendWorkdirResolver, requireSandboxBackendFactory } from "./backend.js";
import { ensureSandboxBrowser } from "./browser.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { resolveEffectiveDockerUser, resolveSandboxDockerUser } from "./docker-user.js";
import { createSandboxFsBridge } from "./fs-bridge.js";
import { toSandboxProvisioningError } from "./provisioning-error.js";
import { readRegisteredSandboxRuntimeIds, updateRegistry } from "./registry.js";
import { resolveSandboxRuntimeStatus } from "./runtime-status.js";
import { assertSshSandboxSecretOwnerAvailable } from "./secret-owner.js";
import { resolveSandboxWorkspaceLayoutPaths } from "./shared.js";
import type { SandboxContext, SandboxWorkspaceInfo } from "./types.js";
import { ensureSandboxWorkspace } from "./workspace.js";

const sandboxLog = createSubsystemLogger("agent/sandbox");

const loadSyncWorkspaceSkills = createLazyRuntimeNamedExport(
  () => import("../../skills/loading/workspace-skill-sync.runtime.js"),
  "syncWorkspaceSkills",
);

async function syncSandboxSkillsToWorkspace(params: {
  sourceWorkspaceDir: string;
  targetWorkspaceDir: string;
  config?: OpenClawConfig;
  agentId: string;
  rawSessionKey: string;
  execOverrides?: ExecPolicyOverrides;
  skillsSnapshot?: SkillSnapshot;
}): Promise<{ eligibility?: SkillEligibilityContext; skillUsagePaths?: SkillUsagePath[] }> {
  try {
    const [syncWorkspaceSkills, { getRemoteSkillEligibility }, { resolveNodeExecEligibility }] =
      await Promise.all([
        loadSyncWorkspaceSkills(),
        import("../../skills/runtime/remote.js"),
        import("../exec-defaults.js"),
      ]);
    const nodeSkills = resolveNodeExecEligibility({
      cfg: params.config,
      sessionKey: params.rawSessionKey,
      agentId: params.agentId,
      execOverrides: params.execOverrides,
    });
    const eligibility: SkillEligibilityContext = {
      nodeSkills,
      remote: getRemoteSkillEligibility({
        advertiseExecNode: nodeSkills.canExec,
      }),
    };
    const skillUsagePaths = await syncWorkspaceSkills({
      sourceWorkspaceDir: params.sourceWorkspaceDir,
      targetWorkspaceDir: params.targetWorkspaceDir,
      config: params.config,
      agentId: params.agentId,
      eligibility,
      skillsSnapshot: params.skillsSnapshot,
    });
    return { eligibility, skillUsagePaths };
  } catch (error) {
    const message = error instanceof Error ? error.message : JSON.stringify(error);
    defaultRuntime.error?.(`Sandbox skill sync failed: ${message}`);
    return {};
  }
}

/**
 * Aligns the host-side path that backs the materialized skills *container bind
 * target* for writable (rw) sandboxes so the sandbox user can traverse and
 * read its mounted skills. Runs after `resolveSandboxDockerUser` resolves the
 * effective container identity and before the backend creates the container.
 *
 * For rw workspaces the writable mount maps `workspaceDir` -> workdir (e.g.
 * `/workspace`), so the container path `/workspace/.openclaw/sandbox-skills/skills`
 * is backed by host `workspaceDir/.openclaw/sandbox-skills/skills`. When that
 * nested path is absent Docker materializes it as root, locking out the
 * non-root sandbox user (uid 1000, or an explicitly configured `docker.user`).
 * See https://github.com/openclaw/openclaw/issues/126631.
 *
 * Ownership follows the *effective* container user (the resolved `docker.user`,
 * honoring an explicit config) rather than the agent workspace owner. The walk
 * is bounded to the `.openclaw/sandbox-skills` subtree beneath `workspaceDir`;
 * the caller's project root (`workspaceDir` itself) is never modified. The
 * helper only runs for Docker/Podman backends (SSH copies the workspace
 * remotely) and refuses to follow a symlinked or non-directory ancestor, so a
 * writable workspace cannot redirect this Gateway-privileged walk outside the
 * workspace.
 *
 * Nonfatal: never throws. A stale or inaccessible state path must not turn into
 * a sandbox-provisioning failure (the canonical skill sync stays best-effort).
 */
async function alignMaterializedSkillsMountOwnership(params: {
  cfg: ReturnType<typeof resolveSandboxConfigForAgent>;
  workspaceDir: string;
}): Promise<void> {
  if (params.cfg.workspaceAccess !== "rw") {
    return;
  }
  // Only Docker/Podman bind-mount this nested target; SSH copies the workspace
  // remotely, so provisioning a local path there is at best a no-op and at
  // worst a surprise local mutation of an unrelated workspace.
  const backend = params.cfg.backend.trim().toLowerCase();
  if (backend !== "docker" && backend !== "podman") {
    return;
  }
  // The root-owned bind-target bug is specific to rootful Docker on Linux, and
  // the descriptor-rooted provisioning below relies on /proc/self/fd, which is
  // Linux-only. Skip on other platforms rather than falling back to an unsafe
  // pathname walk (the lstat-to-mkdir gap could let a writable workspace
  // redirect creation or the privileged metadata change outside it).
  if (process.platform !== "linux") {
    return;
  }
  const resolvedWorkspaceRoot = path.resolve(params.workspaceDir);
  const segments = [".openclaw", "sandbox-skills", "skills"];

  // Resolve the effective container identity the backend will use. An explicitly
  // configured `docker.user` (e.g. "2000:2000") takes precedence over the
  // workspace-owner fallback that `resolveSandboxDockerUser` applies.
  const configuredUser = params.cfg.docker.user?.trim();
  // Parse the user exactly: only a full "uid" or "uid:gid" of non-negative
  // integers counts as numeric (so "1000node" is a named user, not UID 1000).
  // A missing gid (-1) preserves the entry's existing gid on fchown.
  const effectiveUser = resolveEffectiveDockerUser(configuredUser);

  // Provision the bind-target backing path with a descriptor-rooted no-follow
  // walk so neither directory creation nor the privileged ownership change can
  // be redirected outside the workspace by an ancestor replaced with a symlink
  // mid-walk. The workspace root is pinned once with O_NOFOLLOW | O_DIRECTORY;
  // every segment is then created and reopened relative to that descriptor via
  // /proc/self/fd/<fd>/<segment> (a kernel-managed magic-link that a
  // writable-workspace actor cannot swap), and O_NOFOLLOW on every step refuses
  // a symlinked segment, so the privileged fchown/fchmod only ever mutates a
  // real descendant of the pinned root. Only entries this walk CREATES are
  // owned, so a configured docker.user different from the host workspace owner
  // never re-owns existing workspace metadata. All fs ops are best-effort: a
  // failure never aborts sandbox provisioning.
  let rootFd: number | undefined;
  try {
    rootFd = openSync(resolvedWorkspaceRoot, constants.O_NOFOLLOW | constants.O_DIRECTORY);
  } catch {
    return;
  }
  const createdFds: number[] = [];
  const fdsToClose: number[] = [rootFd];
  try {
    let parentFd = rootFd;
    for (const segment of segments) {
      const childPath = `/proc/self/fd/${parentFd}/${segment}`;
      let childFd: number | undefined;
      try {
        childFd = openSync(childPath, constants.O_NOFOLLOW | constants.O_DIRECTORY);
      } catch {
        // Missing: create this single level relative to the pinned parent.
        try {
          mkdirSync(childPath);
        } catch {
          break;
        }
        try {
          childFd = openSync(childPath, constants.O_NOFOLLOW | constants.O_DIRECTORY);
        } catch {
          break;
        }
        createdFds.push(childFd);
      }
      fdsToClose.push(childFd);
      parentFd = childFd;
    }
    // Apply ownership only to the descriptors this walk created, via the
    // no-follow fd. For a numeric docker.user try to fchown to it; if that is
    // not permitted (a non-root process cannot chown to a distinct uid, and
    // rootless Podman keep-id would break if the host bind target were
    // chowned to the literal container id) fall back to fchmod 0o755 so the
    // mount target stays traversable under any user-namespace mapping. A named
    // docker.user cannot be resolved to a uid on the host, so it gets 0o755.
    for (const fd of createdFds) {
      if (effectiveUser) {
        try {
          fchownSync(fd, effectiveUser.uid, effectiveUser.gid);
          continue;
        } catch {
          // Not permitted (e.g. non-root chown to a distinct uid, or a
          // rootless Podman keep-id mismatch); fall through to the
          // traversal-mode fallback.
        }
      }
      try {
        fchmodSync(fd, 0o755);
      } catch {
        // best-effort; never apply a followable fallback to an existing path.
      }
    }
  } finally {
    for (const fd of fdsToClose) {
      try {
        closeSync(fd);
      } catch {
        // best-effort close
      }
    }
  }
}

async function ensureSandboxWorkspaceLayout(params: {
  cfg: ReturnType<typeof resolveSandboxConfigForAgent>;
  agentId: string;
  rawSessionKey: string;
  sandboxPrincipalId?: string;
  config?: OpenClawConfig;
  execOverrides?: ExecPolicyOverrides;
  skillsSnapshot?: SkillSnapshot;
  workspaceDir?: string;
}): Promise<{
  agentWorkspaceDir: string;
  scopeKey: string;
  sandboxWorkspaceDir: string;
  skillsWorkspaceDir: string;
  skillsEligibility?: SkillEligibilityContext;
  skillUsagePaths?: SkillUsagePath[];
  workspaceDir: string;
}> {
  const { cfg, rawSessionKey } = params;
  const { agentWorkspaceDir, sandboxWorkspaceDir, scopeKey, skillsWorkspaceDir, workspaceDir } =
    resolveSandboxWorkspaceLayoutPaths({
      cfg,
      rawSessionKey,
      agentId: params.agentId,
      sandboxPrincipalId: params.sandboxPrincipalId,
      workspaceDir: params.workspaceDir,
    });

  let syncedSkills: Awaited<ReturnType<typeof syncSandboxSkillsToWorkspace>>;
  if (cfg.workspaceAccess !== "rw") {
    await ensureSandboxWorkspace(
      sandboxWorkspaceDir,
      agentWorkspaceDir,
      params.config?.agents?.defaults?.skipBootstrap,
      params.config?.agents?.defaults?.skipOptionalBootstrapFiles,
    );
    syncedSkills = await syncSandboxSkillsToWorkspace({
      sourceWorkspaceDir: agentWorkspaceDir,
      targetWorkspaceDir: sandboxWorkspaceDir,
      config: params.config,
      agentId: params.agentId,
      rawSessionKey,
      execOverrides: params.execOverrides,
      skillsSnapshot: params.skillsSnapshot,
    });
  } else {
    await fs.mkdir(workspaceDir, { recursive: true });
    syncedSkills = await syncSandboxSkillsToWorkspace({
      sourceWorkspaceDir: agentWorkspaceDir,
      targetWorkspaceDir: skillsWorkspaceDir,
      config: params.config,
      agentId: params.agentId,
      rawSessionKey,
      execOverrides: params.execOverrides,
      skillsSnapshot: params.skillsSnapshot,
    });
  }

  return {
    agentWorkspaceDir,
    scopeKey,
    sandboxWorkspaceDir,
    skillsWorkspaceDir,
    ...(syncedSkills.eligibility ? { skillsEligibility: syncedSkills.eligibility } : {}),
    ...(syncedSkills.skillUsagePaths ? { skillUsagePaths: syncedSkills.skillUsagePaths } : {}),
    workspaceDir,
  };
}

function resolveSandboxSession(params: {
  config?: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
}) {
  const rawSessionKey = params.sessionKey?.trim();
  if (!rawSessionKey) {
    return null;
  }

  const runtime = resolveSandboxRuntimeStatus({
    cfg: params.config,
    agentId: params.agentId,
    sessionKey: rawSessionKey,
  });
  if (!runtime.sandboxed) {
    return null;
  }

  const configuredSandbox = resolveSandboxConfigForAgent(params.config, runtime.agentId);
  if (!runtime.sandboxRequired) {
    return { rawSessionKey, runtime, cfg: configuredSandbox };
  }
  if (!runtime.sandboxPrincipalId) {
    throw new Error(
      "A required sandbox cannot be provisioned without its session creator principal.",
    );
  }
  if (configuredSandbox.workspaceAccess === "rw") {
    sandboxLog.warn(
      'Configured sandbox workspaceAccess "rw" is capped to "ro" for a role-required session; guests cannot share the writable agent workspace.',
    );
  }
  // Docker and browser backends replace shared scope keys with a literal name;
  // agent scope lets the creator-qualified key own every sandbox resource.
  const cfg = {
    ...configuredSandbox,
    scope: "agent" as const,
    workspaceAccess: runtime.workspaceAccess,
  };
  return { rawSessionKey, runtime, cfg };
}

function resolveSandboxWorkspaceInfoWorkdir(params: {
  cfg: ReturnType<typeof resolveSandboxConfigForAgent>;
  rawSessionKey: string;
  scopeKey: string;
  workspaceDir: string;
  agentWorkspaceDir: string;
  skillsWorkspaceDir: string;
}): string | undefined {
  return getSandboxBackendWorkdirResolver(params.cfg.backend)?.({
    sessionKey: params.rawSessionKey,
    scopeKey: params.scopeKey,
    workspaceDir: params.workspaceDir,
    agentWorkspaceDir: params.agentWorkspaceDir,
    skillsWorkspaceDir: params.skillsWorkspaceDir,
    cfg: params.cfg,
  });
}

type ResolveSandboxContextParams = {
  config?: OpenClawConfig;
  agentId?: string;
  execOverrides?: ExecPolicyOverrides;
  requireCurrentConfig?: boolean;
  sessionKey?: string;
  skillsSnapshot?: SkillSnapshot;
  workspaceDir?: string;
};

type ResolvedSandboxSession = NonNullable<ReturnType<typeof resolveSandboxSession>>;

function assertSandboxSessionSecretOwnerAvailable(
  config: OpenClawConfig | undefined,
  resolved: ResolvedSandboxSession,
): void {
  if (resolved.cfg.backend !== "ssh") {
    return;
  }
  // Never let an unresolved inline SSH credential silently fall through to
  // ambient host SSH identities for this agent.
  assertSshSandboxSecretOwnerAvailable({
    config,
    scope: resolved.cfg.scope,
    agentId: resolved.runtime.agentId,
  });
}

async function resolveProvisionedSandboxContext(
  params: ResolveSandboxContextParams,
  resolved: ResolvedSandboxSession,
): Promise<SandboxContext> {
  const { rawSessionKey, cfg, runtime } = resolved;

  if (cfg.prune.idleHours !== 0 || cfg.prune.maxAgeDays !== 0) {
    await (await import("./prune.js")).maybePruneSandboxes(cfg);
  }

  const {
    agentWorkspaceDir,
    scopeKey,
    skillsEligibility,
    skillUsagePaths,
    skillsWorkspaceDir,
    workspaceDir,
  } = await ensureSandboxWorkspaceLayout({
    cfg,
    agentId: runtime.agentId,
    rawSessionKey,
    sandboxPrincipalId: runtime.sandboxPrincipalId,
    config: params.config,
    execOverrides: params.execOverrides,
    skillsSnapshot: params.skillsSnapshot,
    workspaceDir: params.workspaceDir,
  });

  const docker = await resolveSandboxDockerUser({
    backend: cfg.backend,
    docker: cfg.docker,
    workspaceDir,
  });
  const resolvedCfg = docker === cfg.docker ? cfg : { ...cfg, docker };

  // Align the container bind target's host-side backing path to the effective
  // container user before the backend creates the container; nonfatal (see
  // #126631). For rw the writable mount maps `workspaceDir` -> workdir, so the
  // container `/workspace/.openclaw/...` is backed by host `workspaceDir/.openclaw/...`;
  // Docker otherwise materializes that nested path as root.
  await alignMaterializedSkillsMountOwnership({
    cfg: resolvedCfg,
    workspaceDir,
  });

  const backendFactory = requireSandboxBackendFactory(resolvedCfg.backend);
  const registeredRuntimeIds = await readRegisteredSandboxRuntimeIds({
    backendId: resolvedCfg.backend,
    scopeKey,
  });
  const backend = await backendFactory({
    sessionKey: rawSessionKey,
    scopeKey,
    ...(registeredRuntimeIds.length > 0 ? { registeredRuntimeIds } : {}),
    workspaceDir,
    agentWorkspaceDir,
    skillsWorkspaceDir,
    cfg: resolvedCfg,
    ...(params.requireCurrentConfig !== undefined
      ? { requireCurrentConfig: params.requireCurrentConfig }
      : {}),
  });
  await updateRegistry({
    containerName: backend.runtimeId,
    backendId: backend.id,
    runtimeLabel: backend.runtimeLabel,
    sessionKey: scopeKey,
    createdAtMs: Date.now(),
    lastUsedAtMs: Date.now(),
    image: backend.configLabel ?? resolvedCfg.docker.image,
    configLabelKind: backend.configLabelKind ?? "Image",
  });

  const resolvedBrowserConfig = resolvedCfg.browser.enabled
    ? resolveBrowserConfig(params.config?.browser, params.config)
    : undefined;
  const evaluateEnabled =
    resolvedBrowserConfig?.evaluateEnabled ?? DEFAULT_BROWSER_EVALUATE_ENABLED;

  const bridgeAuth = cfg.browser.enabled
    ? await (async () => {
        // Sandbox browser bridge server runs on a loopback TCP port; always wire up
        // the same auth that loopback browser clients will send (token/password).
        const cfgForAuth =
          params.config ?? (await import("../../config/config.js")).getRuntimeConfig();
        let browserAuth = resolveBrowserControlAuth(cfgForAuth);
        try {
          const ensured = await ensureBrowserControlAuth({ cfg: cfgForAuth });
          browserAuth = ensured.auth;
        } catch (error) {
          const message = error instanceof Error ? error.message : JSON.stringify(error);
          defaultRuntime.error?.(`Sandbox browser auth ensure failed: ${message}`);
        }
        return browserAuth;
      })()
    : undefined;
  if (resolvedCfg.browser.enabled && backend.capabilities?.browser !== true) {
    throw new Error(`Sandbox backend "${backend.id}" does not support browser sandboxes yet.`);
  }
  const browser =
    resolvedCfg.browser.enabled && backend.capabilities?.browser === true
      ? await ensureSandboxBrowser({
          scopeKey,
          workspaceDir,
          agentWorkspaceDir,
          skillsWorkspaceDir,
          cfg: resolvedCfg,
          evaluateEnabled,
          bridgeAuth,
          ssrfPolicy: resolvedBrowserConfig?.ssrfPolicy,
        })
      : null;

  const sandboxContext: SandboxContext = {
    enabled: true,
    ...(runtime.sandboxRequired ? { required: true } : {}),
    backendId: backend.id,
    sessionKey: rawSessionKey,
    workspaceDir,
    agentWorkspaceDir,
    skillsWorkspaceDir,
    ...(skillsEligibility ? { skillsEligibility } : {}),
    ...(skillUsagePaths ? { skillUsagePaths } : {}),
    workspaceAccess: resolvedCfg.workspaceAccess,
    runtimeId: backend.runtimeId,
    runtimeLabel: backend.runtimeLabel,
    containerName: backend.runtimeId,
    containerWorkdir: backend.workdir,
    docker: resolvedCfg.docker,
    tools: resolvedCfg.tools,
    browserAllowHostControl: resolvedCfg.browser.allowHostControl,
    browser: browser ?? undefined,
    backend,
  };

  sandboxContext.fsBridge =
    backend.createFsBridge?.({ sandbox: sandboxContext }) ??
    createSandboxFsBridge({ sandbox: sandboxContext });

  return sandboxContext;
}

export async function resolveSandboxContext(params: {
  config?: OpenClawConfig;
  agentId?: string;
  execOverrides?: ExecPolicyOverrides;
  requireCurrentConfig?: boolean;
  sessionKey?: string;
  skillsSnapshot?: SkillSnapshot;
  workspaceDir?: string;
}): Promise<SandboxContext | null> {
  const resolved = resolveSandboxSession(params);
  if (!resolved) {
    return null;
  }
  // Once a sandbox session is selected, every remaining step is local
  // provisioning. Preserve that owner boundary across backend, browser,
  // registry, and filesystem-bridge setup so model fallback never retries it.
  try {
    assertSandboxSessionSecretOwnerAvailable(params.config, resolved);
    return await resolveProvisionedSandboxContext(params, resolved);
  } catch (error) {
    throw toSandboxProvisioningError(error, resolved.cfg.backend);
  }
}

export async function ensureSandboxWorkspaceForSession(params: {
  config?: OpenClawConfig;
  sessionKey?: string;
  workspaceDir?: string;
}): Promise<SandboxWorkspaceInfo | null> {
  const resolved = resolveSandboxSession(params);
  if (!resolved) {
    return null;
  }
  assertSandboxSessionSecretOwnerAvailable(params.config, resolved);
  const { rawSessionKey, cfg, runtime } = resolved;

  const {
    agentWorkspaceDir,
    scopeKey,
    skillsEligibility,
    skillUsagePaths,
    skillsWorkspaceDir,
    workspaceDir,
  } = await ensureSandboxWorkspaceLayout({
    cfg,
    agentId: runtime.agentId,
    rawSessionKey,
    sandboxPrincipalId: runtime.sandboxPrincipalId,
    config: params.config,
    workspaceDir: params.workspaceDir,
  });

  const containerWorkdir = resolveSandboxWorkspaceInfoWorkdir({
    cfg,
    rawSessionKey,
    scopeKey,
    workspaceDir,
    agentWorkspaceDir,
    skillsWorkspaceDir,
  });
  return {
    workspaceDir,
    ...(containerWorkdir ? { containerWorkdir } : {}),
    skillsWorkspaceDir,
    ...(skillsEligibility ? { skillsEligibility } : {}),
    ...(skillUsagePaths ? { skillUsagePaths } : {}),
    workspaceAccess: cfg.workspaceAccess,
  };
}
