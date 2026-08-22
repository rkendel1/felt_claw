import type { ChannelIngressQueueClaim, ChannelIngressQueueRecord } from "./ingress-queue.js";

export class IngressAdoptionLostError extends Error {
  readonly code: "guillotined" | "superseded" | "reclaimed";

  constructor(code: "guillotined" | "superseded" | "reclaimed") {
    super(`ingress adoption lost: ${code}`);
    this.name = "IngressAdoptionLostError";
    this.code = code;
  }
}

export function isIngressAdoptionLostError(error: unknown): error is IngressAdoptionLostError {
  return error instanceof IngressAdoptionLostError;
}

export type ChannelIngressDrainDispatchResult =
  | { kind: "completed" }
  | { kind: "deferred" }
  | { kind: "failed-retryable"; error: unknown };

export type ActiveHandlerState<TPayload, TMetadata> = {
  eventId: string;
  laneKey: string;
  claim: ChannelIngressQueueClaim<TPayload, TMetadata>;
  abortController: AbortController;
  startedAt: number;
  phase: "dispatching" | "deferred" | "adopted" | "settled";
  occupiesLane: boolean;
  task: Promise<void>;
  stallTimer?: ReturnType<typeof setTimeout>;
  claimRefreshTimer?: ReturnType<typeof setInterval>;
  /** Closed code: pre-adoption stall watchdog has claimed settle ownership. */
  guillotined: boolean;
  /** Closed code: pre-adoption supersede has claimed settle ownership. */
  superseded: boolean;
  /** Deferred-wait age at the last emitted wait log; throttles the visible signal. */
  deferredWaitLoggedAtMs?: number;
  /** Single settle owner for complete / fail / release / supersede / guillotine. */
  settleOnce: (fn: () => Promise<void>) => Promise<void>;
};

/** Canonical retry owner applied when a pre-adoption stall is guillotined. */
export type IngressDrainStallDisposition<TPayload, TMetadata> = (
  claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
  error: unknown,
) => Promise<void>;

/**
 * Deferred owner reported liveness. Re-arms the pre-adoption window and reports
 * whether this wait is due a visible log line, throttled to one per window so a
 * long queue stays explainable without flooding.
 */
export function admitDeferredHeartbeat<TPayload, TMetadata>(params: {
  state: ActiveHandlerState<TPayload, TMetadata>;
  waitedMs: number;
  windowMs: number;
  rearm: () => void;
}): boolean {
  const { state } = params;
  if (state.phase !== "deferred" || state.guillotined || state.superseded) {
    return false;
  }
  params.rearm();
  if (params.waitedMs - (state.deferredWaitLoggedAtMs ?? 0) < params.windowMs) {
    return false;
  }
  state.deferredWaitLoggedAtMs = params.waitedMs;
  return true;
}

/** Strips enqueue-time zero padding so logged ids match channel-side ids. */
export function displayIngressEventId(eventId: string): string {
  return eventId.replace(/^0+(?=\d)/, "") || eventId;
}

export function activeClaimKey<TPayload, TMetadata>(
  claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
): string {
  return `${claim.id}\0${claim.claim.token}`;
}

export function resolveLaneKey<TPayload, TMetadata>(
  record: ChannelIngressQueueRecord<TPayload, TMetadata>,
  deriveLaneKey?: (record: ChannelIngressQueueRecord<TPayload, TMetadata>) => string | undefined,
  reconcileStoredLaneKey?: (
    record: ChannelIngressQueueRecord<TPayload, TMetadata>,
    storedLaneKey: string,
    derivedLaneKey: string,
  ) => boolean,
): string {
  const derivedLaneKey = deriveLaneKey?.(record);
  const storedLaneKey = record.laneKey;
  if (
    !reconcileStoredLaneKey ||
    storedLaneKey === undefined ||
    derivedLaneKey === undefined ||
    storedLaneKey === derivedLaneKey
  ) {
    return derivedLaneKey ?? storedLaneKey ?? record.id;
  }
  return reconcileStoredLaneKey(record, storedLaneKey, derivedLaneKey)
    ? derivedLaneKey
    : storedLaneKey;
}

export function sortedKeys(keys: Iterable<string>): string[] {
  return [...keys].toSorted((a, b) => a.localeCompare(b));
}
