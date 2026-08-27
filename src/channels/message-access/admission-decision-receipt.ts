import type { DecisionReceiptV1 } from "../../../packages/gateway-protocol/src/index.js";

type ChannelAdmissionCoverageState = "enforced" | "attribution-only" | "unknown" | "unsupported";

/** Build and queue the audit receipt after the owning admission module resolves identity. */
export function recordChannelAdmissionDecisionWithSink(params: {
  contextId: string;
  executionId: string;
  runId: string;
  occurredAt: number;
  coverageState: ChannelAdmissionCoverageState;
  decisionSink?: (receipt: DecisionReceiptV1) => boolean;
}): boolean {
  const missingEvidence =
    params.coverageState === "unknown"
      ? ["channel.admission_evidence"]
      : params.coverageState === "unsupported"
        ? ["channel.adapter_identity"]
        : params.coverageState === "attribution-only"
          ? ["decision.participant_effect"]
          : [];
  return (
    params.decisionSink?.({
      schemaVersion: 1,
      receiptId: `${params.contextId}:channel-admission`,
      contextId: params.contextId,
      executionId: params.executionId,
      runId: params.runId,
      occurredAt: params.occurredAt,
      action: {
        family: "channel",
        operation: "admission",
        summary: "Channel ingress admitted this agent execution.",
      },
      decision: {
        outcome:
          params.coverageState === "unknown" || params.coverageState === "unsupported"
            ? "unknown"
            : "allowed",
        reasonCode:
          params.coverageState === "enforced"
            ? "channel_ingress_participant_enforced"
            : params.coverageState === "attribution-only"
              ? "channel_ingress_attribution_only"
              : params.coverageState === "unsupported"
                ? "channel_ingress_identity_unsupported"
                : "channel_ingress_identity_unknown",
      },
      enforcement: {
        coverageState: params.coverageState,
        evaluatorRef: "channel-ingress",
        policyRefs: [],
        grantRefs: [],
        contextFieldsUsed: params.coverageState === "enforced" ? ["invoker.principal"] : [],
      },
      source: {
        owner: "channel-ingress",
        recordRef: `${params.contextId}:channel-admission`,
        decisionBoundary: "channel-ingress.run-admission",
      },
      missingEvidence,
      remediation:
        params.coverageState === "enforced"
          ? []
          : [
              {
                code: "treat_as_diagnostic_provenance",
                text: "Treat this receipt as diagnostic provenance, not authorization.",
              },
            ],
    }) ?? false
  );
}
