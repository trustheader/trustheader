import { useState } from "react";

import { defaultFetch } from "../shared/fetcher";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  SurfaceState,
  useSurface,
} from "./surface-shared.jsx";

const pendingChangesPath = "/api/v1/pending-changes";

export default function PendingChangesPage() {
  const [reload, setReload] = useState(0);
  const [submitting, setSubmitting] = useState(null);
  const state = useSurface(`${pendingChangesPath}#request-${reload}`);
  const changes = state.status === "ready" ? pendingChanges(state.data) : null;
  async function decide(change, action) {
    setSubmitting(change.id);
    try {
      const response = await defaultFetch(
        `${pendingChangesPath}/${encodeURIComponent(change.id)}/${action}`,
        {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
        },
      );
      if (!response.ok) throw new Error("Pending change decision was rejected.");
      setReload((value) => value + 1);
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
      <SurfaceState state={state}>
        {state.status === "loading" ? <LoadingState label="Loading pending changes" /> : null}
        {state.status === "error" ? (
          <ErrorState title="Pending changes are unavailable">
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
            <p>Evidence: managed-record drift observed at {change.evidence.currentObservedAt}.</p>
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
      </SurfaceState>
    </section>
  );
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
      typeof change.evidence.currentObservedAt === "string",
  );
}
