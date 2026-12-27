import { Timestamp } from "./presentation.jsx";
import { Button } from "@m7kni/ui";
import { useEffect, useRef, useState } from "react";

import { defaultFetch } from "../shared/fetcher";
import {
  isCapabilityUnavailable,
  UnavailableFeatureNotice,
  useInstanceCapabilities,
} from "./instance-capabilities.jsx";
import { ErrorState, FieldError, RouteLoadingState } from "./shell-primitives.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";
import { useSurface } from "./surface-shared.jsx";

const pendingChangesPath = "/api/v1/pending-changes";

export default function PendingChangesPage() {
  const capabilities = useInstanceCapabilities();
  const unavailable = isCapabilityUnavailable(capabilities, "pending_changes");
  const announce = useStatusAnnouncement();
  const [reload, setReload] = useState(0);
  const [submitting, setSubmitting] = useState(null);
  const [decisionError, setDecisionError] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const reviewTrigger = useRef(null);
  const state = useSurface(unavailable ? null : `${pendingChangesPath}#request-${reload}`);
  const changes = !unavailable && state.status === "ready" ? pendingChanges(state.data) : null;
  const selectedChange = changes?.find((change) => change.id === selectedId) ?? null;
  async function decide(change, action) {
    setSubmitting(change.id);
    setDecisionError(null);
    try {
      await submitPendingChangeDecision(change.id, action);
      announce(action === "approve" ? "Pending change approved." : "Pending change declined.");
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
    <section
      aria-label="Pending changes"
      data-screen="pending-changes"
      data-v2-list="pending-changes"
      className="grid min-w-0 gap-6 text-sm text-ink"
    >
      <header className="grid gap-1 border-b border-border pb-4">
        <p className="font-mono text-xs tracking-widest text-ink-muted uppercase">
          Approval-gated remediation
        </p>
        <h1 className="text-base font-semibold">Pending changes</h1>
        <p className="text-ink-soft">
          Only an explicitly approved managed-record change can apply. Unapproved changes expire
          without action.
        </p>
      </header>
      {unavailable ? (
        <UnavailableFeatureNotice
          capability="pending_changes"
          title="Pending changes are unavailable in this deployment flavour"
        >
          Approval-gated DNS remediation requires Cloudflare Workflows and automated DNS
          publication, which are not available in this flavour. Review DNS snapshots and publish
          changes manually in your DNS zone.
        </UnavailableFeatureNotice>
      ) : null}
      {!unavailable && decisionError !== null ? <FieldError>{decisionError}</FieldError> : null}
      {!unavailable && state.status === "loading" ? (
        <RouteLoadingState label="Loading pending changes" />
      ) : null}
      {!unavailable && state.status === "error" ? (
        <ErrorState
          title="Pending changes are unavailable"
          action={
            <Button
              size="sm"
              aria-label="Try again to load pending changes"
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
        <section className="grid gap-2 border-y border-border py-6">
          <h2 className="text-sm font-semibold">No pending changes</h2>
          <p className="text-ink-soft">No managed-record drift is awaiting review.</p>
        </section>
      ) : null}
      {changes !== null && changes.length > 0 ? (
        <div
          role="region"
          aria-label="Pending record changes"
          tabIndex={0}
          className="w-full max-w-full min-w-0 overflow-x-auto border-y border-border bg-surface focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
        >
          <table className="w-full min-w-[36rem] border-collapse text-xs text-ink">
            <caption className="sr-only">
              Managed-record changes awaiting review and their recorded states
            </caption>
            <thead>
              <tr>
                {["Record", "Type", "State", "Review"].map((label) => (
                  <th
                    key={label}
                    scope="col"
                    className="px-3 py-2 text-left font-medium text-ink-muted"
                  >
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {changes.map((change) => (
                <tr
                  key={change.id}
                  data-pending-change={change.id}
                  className="border-t border-border hover:bg-hover"
                >
                  <th
                    scope="row"
                    className="px-3 py-3 text-left font-mono font-medium text-ink wrap-anywhere"
                  >
                    {change.recordName}
                  </th>
                  <td className="px-3 py-3 font-mono">{change.recordType}</td>
                  <td className="px-3 py-3">{change.state}</td>
                  <td className="px-3 py-3">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Review change for ${change.recordName}`}
                      aria-expanded={selectedId === change.id}
                      aria-controls={selectedId === change.id ? "pending-change-review" : undefined}
                      onClick={(event) => {
                        reviewTrigger.current = event.currentTarget;
                        setSelectedId(change.id);
                      }}
                    >
                      Review change
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {selectedChange === null ? null : (
        <PendingChangeReview
          key={selectedChange.id}
          change={selectedChange}
          busy={submitting === selectedChange.id}
          onDecide={(action) => decide(selectedChange, action)}
          onClose={() => {
            setSelectedId(null);
            reviewTrigger.current?.focus();
          }}
        />
      )}
    </section>
  );
}

export function PendingChangeReview({
  change,
  busy = false,
  onDecide = (_value) => {},
  onClose = undefined,
}) {
  const review = useRef(null);
  useEffect(() => {
    review.current?.focus();
  }, []);
  return (
    <section
      id="pending-change-review"
      aria-labelledby="pending-change-review-heading"
      tabIndex={-1}
      ref={review}
      className="grid min-w-0 gap-4 border-y border-border bg-surface p-4 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2 sm:p-6"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2
            id="pending-change-review-heading"
            className="font-mono text-sm font-semibold wrap-anywhere"
          >
            {change.recordName}
          </h2>
          <p className="text-xs text-ink-muted">
            {change.recordType} · {change.state}
          </p>
        </div>
        {onClose ? (
          <Button size="sm" variant="ghost" onClick={onClose}>
            Close review
          </Button>
        ) : null}
      </header>
      <div className="grid min-w-0 gap-4 md:grid-cols-2">
        <section className="min-w-0">
          <h3 className="text-xs font-medium text-ink-muted">Current observed value</h3>
          <pre className="mt-2 max-w-full rounded-md border border-border bg-canvas p-3 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
            {change.currentValues.join("\n") || "(absent)"}
          </pre>
        </section>
        <section className="min-w-0">
          <h3 className="text-xs font-medium text-ink-muted">Proposed managed value</h3>
          <pre className="mt-2 max-w-full rounded-md border border-border bg-canvas p-3 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
            {change.proposedValues.join("\n")}
          </pre>
        </section>
      </div>
      <p className="text-xs text-ink-muted">
        Evidence: managed-record drift changed between{" "}
        <Timestamp value={change.evidence.previousObservedAt} /> and{" "}
        <Timestamp value={change.evidence.currentObservedAt} />.
      </p>
      {change.state === "pending" ? (
        <div className="grid gap-3 border-t border-border pt-4">
          <p className="text-sm text-ink-soft">
            Approval publishes the proposed managed value. Declining retains the observed record and
            makes no DNS change.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => onDecide("approve")}>
              Approve and apply
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => onDecide("decline")}>
              Decline
            </Button>
          </div>
        </div>
      ) : null}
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
