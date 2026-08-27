import { createHash } from "node:crypto";
import { globSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { parse as parseYaml } from "yaml";
import { trimLogTail } from "./restart-sentinel.js";
import { DEV_BRANCH, resolveDevUpstreamRefs } from "./update-channels.js";
import { resolveDevUpdateTargetRevision, type DevUpdateTarget } from "./update-dev-target.js";
import {
  managerInstallArgs,
  managerInstallIgnoreScriptsArgs,
  managerScriptArgs,
  resolveUpdateBuildManager,
} from "./update-package-manager.js";
import { MAX_LOG_CHARS, runStep } from "./update-runner-command.js";
import {
  resolveBuildEnv,
  resolveDevPreflightLintEnv,
  resolveInstallEnv,
  shouldInstallWithoutScriptsOnWindows,
  shouldRunDevPreflightLint,
} from "./update-runner-git-commands.js";
import type {
  CommandRunner,
  RunStepOptions,
  UpdateRunResult,
  UpdateStepResult,
} from "./update-runner-types.js";

const PREFLIGHT_MAX_COMMITS = 10;
const PREFLIGHT_TEMP_PREFIX =
  process.platform === "win32" ? "ocu-pf-" : "openclaw-update-preflight-";
const PREFLIGHT_WORKTREE_DIRNAME = process.platform === "win32" ? "wt" : "worktree";
const PREFLIGHT_CLEANUP_TIMEOUT_MS = 60_000;
const WINDOWS_PREFLIGHT_BASE_DIR = "ocu";
const PREFLIGHT_DEPENDENCY_INPUTS = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "bun.lock",
  "bun.lockb",
  ".npmrc",
  ".pnpmfile.cjs",
  ".pnpmfile.js",
  ".pnpmfile.mjs",
  "bunfig.toml",
] as const;

type StepFactory = (
  name: string,
  argv: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
) => RunStepOptions;

type GitDevPreflightResult =
  | {
      status: "ok";
      selectedSha: string;
      selectedDevUpstream: string | null;
      localDevBranchExists: boolean | null;
    }
  | { status: "error" | "skipped"; reason: NonNullable<UpdateRunResult["reason"]> };

function normalizeDevTargetRef(value?: string | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function looksLikeFullCommitSha(value: string): boolean {
  return /^[0-9a-f]{40}$/i.test(value.trim());
}

function resolveTagFetchRef(candidate: string): string | null {
  const ref = candidate.endsWith("^{}") ? candidate.slice(0, -"^{}".length) : candidate;
  return ref.startsWith("refs/tags/") ? ref : null;
}

function buildDevTargetRefResolutionCandidates(devTargetRef: string): string[] {
  const trimmed = devTargetRef.trim();
  const candidates: string[] = [];
  const addCandidate = (candidate?: string | null) => {
    if (candidate && !candidates.includes(candidate)) {
      candidates.push(candidate);
    }
  };
  if (looksLikeFullCommitSha(trimmed) || trimmed.startsWith("refs/remotes/")) {
    addCandidate(trimmed);
    return candidates;
  }
  if (trimmed.startsWith("refs/heads/")) {
    addCandidate(`refs/remotes/origin/${trimmed.slice("refs/heads/".length)}`);
    return candidates;
  }
  if (trimmed.startsWith("origin/")) {
    addCandidate(`refs/remotes/${trimmed}`);
    return candidates;
  }
  if (trimmed.startsWith("refs/tags/")) {
    addCandidate(`${trimmed}^{}`);
    addCandidate(trimmed);
    return candidates;
  }
  // Plain branch names resolve from the freshly fetched remote ref.
  addCandidate(`refs/remotes/origin/${trimmed}`);
  addCandidate(`refs/tags/${trimmed}^{}`);
  addCandidate(`refs/tags/${trimmed}`);
  return candidates;
}

function resolvePreflightWorktreeDir(preflightRoot: string) {
  return path.join(preflightRoot, PREFLIGHT_WORKTREE_DIRNAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveWorkspaceManifestPattern(pattern: string): { negative: boolean; value: string } {
  const negative = pattern.startsWith("!");
  const value = (negative ? pattern.slice(1) : pattern).replace(/^\.\//u, "").replace(/\/+$/u, "");
  return {
    negative,
    value:
      value === "." || value === ""
        ? "package.json"
        : value === "package.json" || value.endsWith("/package.json")
          ? value
          : `${value}/package.json`,
  };
}

async function resolvePreflightWorkspaceManifestPaths(
  worktreeDir: string,
): Promise<string[] | null> {
  let workspaceSource: string;
  try {
    workspaceSource = await fs.readFile(path.join(worktreeDir, "pnpm-workspace.yaml"), "utf8");
  } catch (error) {
    // SAFETY: Node fs errors expose an optional errno code property.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }

  try {
    const workspace = parseYaml(workspaceSource) as unknown;
    const packagePatterns = isRecord(workspace) ? workspace.packages : undefined;
    if (packagePatterns === undefined) {
      return [];
    }
    if (!Array.isArray(packagePatterns)) {
      return null;
    }
    const stringPatterns = packagePatterns.filter(
      (pattern): pattern is string => typeof pattern === "string",
    );
    if (stringPatterns.length !== packagePatterns.length) {
      return null;
    }
    const manifests = new Set<string>();
    for (const rawPattern of stringPatterns) {
      const { negative, value } = resolveWorkspaceManifestPattern(rawPattern);
      const matches = globSync(value, { cwd: worktreeDir });
      for (const match of matches) {
        const relativePath = match.split(path.sep).join("/").replace(/^\.\//u, "");
        if (negative) {
          manifests.delete(relativePath);
        } else {
          manifests.add(relativePath);
        }
      }
    }
    return [...manifests].toSorted((left, right) => left.localeCompare(right));
  } catch {
    // Invalid workspace metadata must disable reuse rather than omit a manifest.
    return null;
  }
}

async function hashPreflightPatchFiles(hash: ReturnType<typeof createHash>, worktreeDir: string) {
  const visit = async (relativeDir: string): Promise<void> => {
    const absoluteDir = path.join(worktreeDir, relativeDir);
    let entries;
    try {
      entries = await fs.readdir(absoluteDir, { withFileTypes: true });
    } catch (error) {
      // SAFETY: Node fs errors expose an optional errno code property.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
    for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
      const relativePath = path.join(relativeDir, entry.name);
      if (entry.isDirectory()) {
        await visit(relativePath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const contents = await fs.readFile(path.join(worktreeDir, relativePath));
      hash
        .update(relativePath.split(path.sep).join("/"))
        .update("\0")
        .update(contents)
        .update("\0");
    }
  };

  await visit("patches");
}

async function resolvePreflightDependencyFingerprint(
  worktreeDir: string,
  manager: string,
  installArgv: readonly string[],
  installEnv?: NodeJS.ProcessEnv,
): Promise<string | null> {
  try {
    const hash = createHash("sha256");
    hash.update(
      "manager=" + manager + "\0node=" + process.execPath + "\0" + process.version + "\0",
    );
    hash.update("install=" + installArgv.join("\0") + "\0");
    for (const [key, value] of Object.entries(installEnv ?? {}).sort(([left], [right]) =>
      left.localeCompare(right),
    )) {
      if (value != null) {
        hash.update("env=" + key + "\0" + value + "\0");
      }
    }
    const dependencyInputPaths = new Set<string>(PREFLIGHT_DEPENDENCY_INPUTS);
    const workspaceManifestPaths = await resolvePreflightWorkspaceManifestPaths(worktreeDir);
    if (workspaceManifestPaths === null) {
      return null;
    }
    for (const relativePath of workspaceManifestPaths) {
      dependencyInputPaths.add(relativePath);
    }
    for (const relativePath of dependencyInputPaths) {
      try {
        const contents = await fs.readFile(path.join(worktreeDir, relativePath));
        hash.update(relativePath).update("\0").update(contents).update("\0");
      } catch (error) {
        // SAFETY: Node fs errors expose an optional errno code property.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          return null;
        }
      }
    }
    await hashPreflightPatchFiles(hash, worktreeDir);
    return hash.digest("hex");
  } catch {
    // The fingerprint is an optimization only. If it cannot be computed,
    // retain the existing dependency-install safety path.
    return null;
  }
}

async function createPreflightRoot() {
  if (process.platform === "win32" && path.sep === "\\") {
    const baseDir = path.win32.join(process.env.SystemDrive ?? "C:", WINDOWS_PREFLIGHT_BASE_DIR);
    await fs.mkdir(baseDir, { recursive: true });
    return fs.mkdtemp(path.win32.join(baseDir, PREFLIGHT_TEMP_PREFIX));
  }
  return fs.mkdtemp(path.join(os.tmpdir(), PREFLIGHT_TEMP_PREFIX));
}

async function removePathRecursive(target: string) {
  await fs
    .rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
    .catch(() => {});
}

async function repairPreflightCleanup(worktreeDir: string, preflightRoot: string) {
  try {
    await fs.rm(worktreeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    await fs.rm(preflightRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    return true;
  } catch {
    return false;
  }
}

async function resolveExplicitTarget(params: {
  devTargetRef: string;
  gitRoot: string;
  steps: UpdateStepResult[];
  step: StepFactory;
}): Promise<string | null> {
  for (const candidate of buildDevTargetRefResolutionCandidates(params.devTargetRef)) {
    const tagFetchRef = resolveTagFetchRef(candidate);
    if (tagFetchRef) {
      const remoteStep = await runStep(
        params.step("git remote", ["git", "-C", params.gitRoot, "remote"], params.gitRoot),
      );
      const remotes = normalizeStringEntries((remoteStep.stdoutTail ?? "").split("\n"));
      let fetchedTag = false;
      for (const remote of remotes) {
        const fetchStep = await runStep(
          params.step(
            `git fetch ${remote} ${tagFetchRef}`,
            ["git", "-C", params.gitRoot, "fetch", remote, `+${tagFetchRef}:${tagFetchRef}`],
            params.gitRoot,
          ),
        );
        if (fetchStep.exitCode === 0) {
          fetchedTag = true;
          break;
        }
      }
      if (remotes.length > 0 && !fetchedTag) {
        continue;
      }
    }
    const shaStep = await runStep(
      params.step(
        `git rev-parse ${candidate}`,
        ["git", "-C", params.gitRoot, "rev-parse", candidate],
        params.gitRoot,
      ),
    );
    const sha = shaStep.stdoutTail?.trim();
    if (shaStep.exitCode === 0 && sha) {
      return sha;
    }
  }
  return null;
}

async function resolveUpstreamCandidates(params: {
  gitRoot: string;
  needsCheckoutMain: boolean;
  steps: UpdateStepResult[];
  step: StepFactory;
}): Promise<
  | {
      status: "ok";
      sha: string;
      candidates: string[];
      selectedDevUpstream: string | null;
      localDevBranchExists: boolean | null;
    }
  | { status: "error" | "skipped"; reason: NonNullable<UpdateRunResult["reason"]> }
> {
  let localDevBranchExists: boolean | null = null;
  let remoteBranchRefs: string[] = [];
  if (params.needsCheckoutMain) {
    const localMainStep = await runStep(
      params.step(
        `git show-ref ${DEV_BRANCH}`,
        ["git", "-C", params.gitRoot, "show-ref", "--verify", `refs/heads/${DEV_BRANCH}`],
        params.gitRoot,
      ),
    );
    localDevBranchExists = localMainStep.exitCode === 0;
  }
  if (params.needsCheckoutMain && localDevBranchExists === false) {
    const remoteStep = await runStep(
      params.step("git remote", ["git", "-C", params.gitRoot, "remote"], params.gitRoot),
    );
    if (remoteStep.exitCode === 0) {
      remoteBranchRefs = normalizeStringEntries((remoteStep.stdoutTail ?? "").split("\n")).map(
        (remote) => `refs/remotes/${remote}/${DEV_BRANCH}`,
      );
    }
  }
  const upstreamRefs = resolveDevUpstreamRefs(params.needsCheckoutMain, remoteBranchRefs);
  let upstreamSha: string | null = null;
  let selectedDevUpstream: string | null = null;
  let sawResolvableUpstreamRef = false;
  for (const upstreamRef of upstreamRefs) {
    if (upstreamRef.endsWith("@{upstream}")) {
      const upstreamStep = await runStep(
        params.step(
          "upstream check",
          [
            "git",
            "-C",
            params.gitRoot,
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            upstreamRef,
          ],
          params.gitRoot,
        ),
      );
      if (upstreamStep.exitCode !== 0) {
        continue;
      }
      sawResolvableUpstreamRef = true;
    }
    const shaStep = await runStep(
      params.step(
        `git rev-parse ${upstreamRef}`,
        ["git", "-C", params.gitRoot, "rev-parse", upstreamRef],
        params.gitRoot,
      ),
    );
    const sha = shaStep.stdoutTail?.trim();
    if (shaStep.exitCode === 0 && sha) {
      upstreamSha = sha;
      selectedDevUpstream = /^refs\/remotes\/(.+)$/u.exec(upstreamRef)?.[1] ?? null;
      break;
    }
    if (shaStep.exitCode === 0) {
      sawResolvableUpstreamRef = true;
    }
  }
  if (!upstreamSha) {
    return sawResolvableUpstreamRef
      ? { status: "error", reason: "no-upstream-sha" }
      : { status: "skipped", reason: "no-upstream" };
  }
  const revListStep = await runStep(
    params.step(
      "git rev-list",
      [
        "git",
        "-C",
        params.gitRoot,
        "rev-list",
        `--max-count=${PREFLIGHT_MAX_COMMITS}`,
        upstreamSha,
      ],
      params.gitRoot,
    ),
  );
  if (revListStep.exitCode !== 0) {
    return { status: "error", reason: "preflight-revlist-failed" };
  }
  const candidates = normalizeStringEntries((revListStep.stdoutTail ?? "").split("\n"));
  if (candidates.length === 0) {
    return { status: "error", reason: "preflight-no-candidates" };
  }
  return {
    status: "ok",
    sha: upstreamSha,
    candidates,
    selectedDevUpstream,
    localDevBranchExists,
  };
}

async function testPreflightCandidates(params: {
  gitRoot: string;
  worktreeDir: string;
  candidates: string[];
  runCommand: CommandRunner;
  timeoutMs: number;
  defaultCommandEnv: NodeJS.ProcessEnv | undefined;
  steps: UpdateStepResult[];
  step: StepFactory;
}): Promise<{
  selectedSha: string | null;
  managerReason: string | null;
  sawOtherFailure: boolean;
}> {
  let selectedSha: string | null = null;
  let managerReason: string | null = null;
  let sawOtherFailure = false;
  const installedDependencyFingerprints = new Set<string>();
  for (const sha of params.candidates) {
    const shortSha = sha.slice(0, 8);
    const checkoutStep = await runStep(
      params.step(
        `preflight checkout (${shortSha})`,
        ["git", "-C", params.worktreeDir, "checkout", "--detach", sha],
        params.worktreeDir,
      ),
    );
    if (checkoutStep.exitCode !== 0) {
      sawOtherFailure = true;
      continue;
    }
    const manager = await resolveUpdateBuildManager(
      (argv, options) =>
        params.runCommand(argv, { timeoutMs: options.timeoutMs, env: options.env }),
      params.worktreeDir,
      params.timeoutMs,
      params.defaultCommandEnv,
      "require-preferred",
    );
    if (manager.kind === "missing-required") {
      managerReason = manager.reason;
      params.steps.push({
        name: `preflight package manager (${shortSha})`,
        command: `resolve ${manager.preferred} package manager`,
        cwd: params.worktreeDir,
        durationMs: 0,
        exitCode: 1,
        stderrTail: managerReason,
      });
      continue;
    }
    try {
      const preferIgnoreScripts = shouldInstallWithoutScriptsOnWindows(manager.manager);
      const ignoreScriptsArgv = managerInstallIgnoreScriptsArgs(manager.manager);
      const installArgv =
        preferIgnoreScripts && ignoreScriptsArgv
          ? ignoreScriptsArgv
          : managerInstallArgs(manager.manager, {
              compatFallback: manager.fallback && manager.manager === "npm",
            });
      const installName = preferIgnoreScripts
        ? `preflight deps install (ignore scripts) (${shortSha})`
        : `preflight deps install (${shortSha})`;
      const installEnv = resolveInstallEnv(manager.manager, manager.env);
      // Normal installs execute lifecycle scripts whose source and side effects
      // are not fully represented by the dependency metadata fingerprint. Only
      // script-suppressed installs can safely reuse a prior candidate's state.
      const canReuseDependencyInstall = installArgv.includes("--ignore-scripts");
      const dependencyFingerprint = canReuseDependencyInstall
        ? await resolvePreflightDependencyFingerprint(
            params.worktreeDir,
            manager.manager,
            installArgv,
            installEnv,
          )
        : null;
      const dependenciesAlreadyInstalled =
        dependencyFingerprint !== null &&
        installedDependencyFingerprints.has(dependencyFingerprint);
      const installStep = dependenciesAlreadyInstalled
        ? (() => {
            const skippedStep: UpdateStepResult = {
              name: installName,
              command: installArgv.join(" "),
              cwd: params.worktreeDir,
              durationMs: 0,
              exitCode: 0,
              stdoutTail: "skipped; dependency fingerprint already installed in this preflight",
            };
            params.steps.push(skippedStep);
            return skippedStep;
          })()
        : await runStep(params.step(installName, installArgv, params.worktreeDir, installEnv));
      if (installStep.exitCode !== 0) {
        sawOtherFailure = true;
        continue;
      }
      if (dependencyFingerprint !== null) {
        installedDependencyFingerprints.add(dependencyFingerprint);
      }
      const runCandidateCheck = async (name: string, argv: string[], env?: NodeJS.ProcessEnv) => {
        const check = params.step(`preflight ${name} (${shortSha})`, argv, params.worktreeDir, env);
        return (await runStep(check)).exitCode === 0;
      };
      const buildArgs = managerScriptArgs(manager.manager, "build");
      const buildEnv = resolveBuildEnv(
        manager.env,
        path.join(params.gitRoot, ".artifacts", "build-all-cache"),
      );
      const configCommand = ["config", "validate", "--json"];
      const configArgs = managerScriptArgs(manager.manager, "openclaw", configCommand);
      const lintArgs = managerScriptArgs(manager.manager, "lint");
      if (
        !(await runCandidateCheck("build", buildArgs, buildEnv)) ||
        !(await runCandidateCheck("config validate", configArgs, manager.env)) ||
        (shouldRunDevPreflightLint() &&
          !(await runCandidateCheck("lint", lintArgs, resolveDevPreflightLintEnv(manager.env))))
      ) {
        sawOtherFailure = true;
        continue;
      }
      selectedSha = sha;
      break;
    } finally {
      await manager.cleanup?.();
    }
  }
  return { selectedSha, managerReason, sawOtherFailure };
}

export async function runGitDevPreflight(params: {
  gitRoot: string;
  devTarget?: DevUpdateTarget;
  needsCheckoutMain: boolean;
  runCommand: CommandRunner;
  timeoutMs: number;
  defaultCommandEnv: NodeJS.ProcessEnv | undefined;
  steps: UpdateStepResult[];
  step: StepFactory;
}): Promise<GitDevPreflightResult> {
  const devTargetRef = params.devTarget
    ? normalizeDevTargetRef(resolveDevUpdateTargetRevision(params.devTarget))
    : null;
  let preflightBaseSha: string;
  let candidates: string[];
  let selectedDevUpstream: string | null = null;
  let localDevBranchExists: boolean | null = null;
  if (devTargetRef) {
    const targetSha = await resolveExplicitTarget({ ...params, devTargetRef });
    if (!targetSha) {
      return { status: "error", reason: "no-target-sha" };
    }
    preflightBaseSha = targetSha;
    candidates = [targetSha];
    if (params.devTarget?.mode === "tracked") {
      const ancestryStep = await runStep(
        params.step(
          "tracked target ancestry",
          [
            "git",
            "-C",
            params.gitRoot,
            "merge-base",
            "--is-ancestor",
            targetSha,
            `${params.devTarget.upstreamRef}^{commit}`,
          ],
          params.gitRoot,
        ),
      );
      if (ancestryStep.exitCode !== 0) {
        return { status: "error", reason: "tracked-upstream-invalid" };
      }
    }
  } else {
    const upstream = await resolveUpstreamCandidates(params);
    if (upstream.status !== "ok") {
      return upstream;
    }
    preflightBaseSha = upstream.sha;
    candidates = upstream.candidates;
    selectedDevUpstream = upstream.selectedDevUpstream;
    localDevBranchExists = upstream.localDevBranchExists;
  }

  const preflightRoot = await createPreflightRoot();
  const worktreeDir = resolvePreflightWorktreeDir(preflightRoot);
  const worktreeStep = await runStep(
    params.step(
      "preflight worktree",
      ["git", "-C", params.gitRoot, "worktree", "add", "--detach", worktreeDir, preflightBaseSha],
      params.gitRoot,
    ),
  );
  if (worktreeStep.exitCode !== 0) {
    await removePathRecursive(preflightRoot);
    return { status: "error", reason: "preflight-worktree-failed" };
  }

  let tested: Awaited<ReturnType<typeof testPreflightCandidates>>;
  try {
    tested = await testPreflightCandidates({ ...params, worktreeDir, candidates });
  } finally {
    const removeStep = await runStep({
      ...params.step(
        "preflight cleanup",
        ["git", "-C", params.gitRoot, "worktree", "remove", "--force", worktreeDir],
        params.gitRoot,
      ),
      timeoutMs: Math.min(params.timeoutMs, PREFLIGHT_CLEANUP_TIMEOUT_MS),
    });
    if (removeStep.exitCode !== 0 && (await repairPreflightCleanup(worktreeDir, preflightRoot))) {
      removeStep.exitCode = 0;
      const message =
        process.platform === "win32"
          ? "windows fallback cleanup removed preflight tree"
          : "fallback cleanup removed preflight tree";
      removeStep.stderrTail = trimLogTail(
        [removeStep.stderrTail, message].filter(Boolean).join("\n"),
        MAX_LOG_CHARS,
      );
    }
    await params
      .runCommand(["git", "-C", params.gitRoot, "worktree", "prune"], {
        cwd: params.gitRoot,
        timeoutMs: params.timeoutMs,
      })
      .catch(() => null);
    await removePathRecursive(preflightRoot);
  }
  if (!tested.selectedSha) {
    return {
      status: "error",
      reason:
        tested.managerReason && !tested.sawOtherFailure
          ? tested.managerReason
          : "preflight-no-good-commit",
    };
  }
  return {
    status: "ok",
    selectedSha: tested.selectedSha,
    selectedDevUpstream,
    localDevBranchExists,
  };
}
