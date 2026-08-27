import fs from "node:fs/promises";
import type { SandboxDockerConfig } from "./types.js";

const NUMERIC_ID_RE = /^(0|[1-9][0-9]*)$/;

/**
 * Resolve an explicitly configured `docker.user` to a numeric uid/gid pair,
 * rejecting partial matches such as `"1000node"` that only share a numeric
 * prefix. Returns `null` for any non-numeric value (a named user the host
 * cannot resolve to a uid); the caller then falls back to a mode-only change.
 *
 * Accepted forms: `"uid"` (gid preserved as -1) and `"uid:gid"`. Any other
 * shape (empty, `":gid"`, `"uid:"`, `"uid:gid:extra"`, a non-digit anywhere)
 * is treated as a named user so ownership is never assigned from an
 * accidentally-truncated parse.
 */
export function resolveEffectiveDockerUser(
  configuredUser: string | undefined,
): { uid: number; gid: number } | null {
  const user = configuredUser?.trim();
  if (!user) {
    return null;
  }
  const parts = user.split(":");
  const uidText = parts[0];
  if (uidText === undefined || !NUMERIC_ID_RE.test(uidText)) {
    return null;
  }
  if (parts.length === 1) {
    return { uid: Number.parseInt(uidText, 10), gid: -1 };
  }
  if (parts.length === 2) {
    const gidText = parts[1];
    if (gidText === undefined || !NUMERIC_ID_RE.test(gidText)) {
      return null;
    }
    return {
      uid: Number.parseInt(uidText, 10),
      gid: Number.parseInt(gidText, 10),
    };
  }
  return null;
}

export async function resolveSandboxDockerUser(params: {
  backend: string;
  docker: SandboxDockerConfig;
  workspaceDir: string;
  stat?: (workspaceDir: string) => Promise<{ uid: number; gid: number }>;
}): Promise<SandboxDockerConfig> {
  const configuredUser = params.docker.user?.trim();
  if (configuredUser) {
    return params.docker;
  }
  const backend = params.backend.trim().toLowerCase();
  if (backend !== "docker" && backend !== "podman") {
    return params.docker;
  }
  const stat = params.stat ?? ((workspaceDir: string) => fs.stat(workspaceDir));
  try {
    const workspaceStat = await stat(params.workspaceDir);
    const uid = Number.isInteger(workspaceStat.uid) ? workspaceStat.uid : null;
    const gid = Number.isInteger(workspaceStat.gid) ? workspaceStat.gid : null;
    if (uid === null || gid === null || uid < 0 || gid < 0) {
      return params.docker;
    }
    if (backend === "podman" && (uid === 0 || gid === 0)) {
      return params.docker;
    }
    return { ...params.docker, user: `${uid}:${gid}` };
  } catch {
    return params.docker;
  }
}
