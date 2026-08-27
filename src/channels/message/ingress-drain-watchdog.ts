/**
 * Pre-adoption stall watchdog for one claimed ingress event.
 *
 * Fires only while a handler has neither adopted nor settled. A deferred owner
 * that keeps reporting liveness re-arms the window instead of being guillotined:
 * waiting out a busy session is healthy queueing, not a stalled handler.
 */
import {
  type ActiveHandlerState,
  displayIngressEventId,
  type IngressDrainStallDisposition,
} from "./ingress-drain-state.js";

export function clearIngressStallTimer<TPayload, TMetadata>(
  state: ActiveHandlerState<TPayload, TMetadata>,
): void {
  if (state.stallTimer) {
    clearTimeout(state.stallTimer);
    state.stallTimer = undefined;
  }
}

export function armIngressStallWatchdog<TPayload, TMetadata>(params: {
  state: ActiveHandlerState<TPayload, TMetadata>;
  timeoutMs: number;
  now: () => number;
  log: (message: string) => void;
  formatError: (err: unknown) => string;
  applyFailureDisposition: IngressDrainStallDisposition<TPayload, TMetadata>;
}): void {
  const { state } = params;
  clearIngressStallTimer(state);
  state.stallTimer = setTimeout(() => {
    // Pre-adoption only (dispatching OR deferred). Timer is not cleared by deferral.
    if (state.phase !== "dispatching" && state.phase !== "deferred") {
      return;
    }
    const ageMs = params.now() - state.startedAt;
    const displayId = displayIngressEventId(state.eventId);
    const message = `Channel ingress claim→adoption stalled for event ${displayId} on lane ${state.laneKey} after ${ageMs}ms; applying retry policy (handler-timeout).`;
    const timeoutError = new Error(message);
    // Closed guillotine flag — catch must not string-sniff errors.
    state.guillotined = true;
    clearIngressStallTimer(state);
    params.log(message);
    try {
      state.abortController.abort(timeoutError);
    } catch {
      // AbortController.abort is not fallible in practice.
    }
    // Route the timeout through the canonical retry owner. A release/fail write
    // error must not falsely settle (would stop heartbeat and wedge recovery).
    void state
      .settleOnce(async () => {
        await params.applyFailureDisposition(state.claim, timeoutError);
      })
      .catch((err: unknown) => {
        params.log(
          `ingress drain: failed to settle stalled event ${displayId}; holding claim: ${params.formatError(err)}`,
        );
      });
  }, params.timeoutMs);
  state.stallTimer.unref?.();
}
