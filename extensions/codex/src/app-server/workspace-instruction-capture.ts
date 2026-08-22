import type { EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness-runtime";

/** Whether this attempt may freeze the agent-workspace instruction snapshot into its binding. */
export function shouldCaptureCodexAgentWorkspaceInstructions(
  params: EmbeddedRunAttemptParams,
): boolean {
  return !(
    params.bootstrapContextMode === "lightweight" && params.bootstrapContextRunKind === "cron"
  );
}

/** Builds the durable binding fields only when this attempt may own the frozen snapshot. */
export function buildCodexAgentWorkspaceInstructionBinding(
  params: EmbeddedRunAttemptParams,
  instructions: string | undefined,
):
  | {
      agentWorkspaceDeveloperInstructionsCaptured: true;
      agentWorkspaceDeveloperInstructions: string | undefined;
    }
  | Record<string, never> {
  return shouldCaptureCodexAgentWorkspaceInstructions(params)
    ? {
        agentWorkspaceDeveloperInstructionsCaptured: true,
        agentWorkspaceDeveloperInstructions: instructions,
      }
    : {};
}
