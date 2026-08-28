import { useState } from "react";

import { defaultFetch } from "../shared/fetcher";
import { Button, EmptyState, ErrorState, LoadingState } from "./design-system.jsx";
import { useSurface } from "./surface-shared.jsx";

const pendingChangesPath = "/api/v1/pending-changes";

export default function PendingChangesPage() {
  const [reload, setReload] = useState(0);
  const [submitting, setSubmitting] = useState(null);
  const [decisionError, setDecisionError] = useState(null);
  const state = useSurface(`${pendingChangesPath}#request-${reload}`);
  const changes = state.status === "ready" ? pendingChanges(state.data) : null;
  async function decide(change, action) {
    setSubmitting(change.id);
    setDecisionError(null);
    try {
      await submitPendingChangeDecision(change.id, action);
      setReload((value) => value + 1);
    } catch (error) {
      setDecisionError(
        error instanceof Error ? error.message : "Pending change decision was rejected.",
      );
    } finally {
      setSubmitting(null);
    }
  }
  return (
    <section aria-label="Pending changes" data-screen="pending-changes">
      <p className="eyebrow">Approval-gated remediation</p>
      <h2>Pending changes</h2>
      <p>
        Only an explicitly approved managed-record change can apply. Unapproved changes expire
        without action.
      </p>
      {decisionError === null ? null : <p role="alert">{decisionError}</p>}
      {state.status === "loading" ? <LoadingState label="Loading pending changes" /> : null}
      {state.status === "error" ? (
        <ErrorState
          title="Pending changes are unavailable"
          action={
            <Button
              aria-label="Retry loading pending changes"
              onClick={() => setReload((value) => value + 1)}
            >
              Try again
            </Button>
          }
        >
          The protected change queue could not be loaded.
        </ErrorState>
      ) : null}
      {changes !== null && changes.length === 0 ? (
        <EmptyState title="No pending changes">
          No managed-record drift is awaiting review.
        </EmptyState>
      ) : null}
      {changes?.map((change) => (
        <article key={change.id} data-pending-change={change.id}>
          <h3>{change.recordName}</h3>
          <p>
            {change.recordType} · {change.state}
          </p>
          <h4>Current observed value</h4>
          <code>{change.currentValues.join("\n") || "(absent)"}</code>
          <h4>Proposed managed value</h4>
          <code>{change.proposedValues.join("\n")}</code>
          <p>
            Evidence: managed-record drift changed between {change.evidence.previousObservedAt} and{" "}
            {change.evidence.currentObservedAt}.
          </p>
          {change.state === "pending" ? (
            <p>
              <button
                type="button"
                disabled={submitting === change.id}
                onClick={() => decide(change, "approve")}
              >
                Approve and apply
              </button>
              <button
                type="button"
                disabled={submitting === change.id}
                onClick={() => decide(change, "decline")}
              >
                Decline
              </button>
            </p>
          ) : null}
        </article>
      ))}
    </section>
  );
}

export async function submitPendingChangeDecision(changeId, action, request = defaultFetch) {
  const decisionPath =
    action === "approve"
      ? `${pendingChangesPath}/${encodeURIComponent(changeId)}/approve`
      : `${pendingChangesPath}/${encodeURIComponent(changeId)}/decline`;
  const response = await request(decisionPath, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? "Pending change decision was rejected.");
  }
}

function pendingChanges(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Array.isArray(value.changes)
  )
    return null;
  return value.changes.filter(
    (change) =>
      change !== null &&
      typeof change === "object" &&
      typeof change.id === "string" &&
      Array.isArray(change.currentValues) &&
      Array.isArray(change.proposedValues) &&
      typeof change.recordName === "string" &&
      typeof change.recordType === "string" &&
      typeof change.state === "string" &&
      change.evidence !== null &&
      typeof change.evidence === "object" &&
      change.evidence.heuristic === "managed-record-drift" &&
      typeof change.evidence.previousObservedAt === "string" &&
      typeof change.evidence.currentObservedAt === "string",
  );
}
