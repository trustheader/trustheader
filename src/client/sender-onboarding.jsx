import { Button, StatusWord } from "@m7kni/ui";
import { useState } from "react";

import { sourceDecisionLabel } from "../shared/operator-copy.ts";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { calloutClass } from "./shell-primitives.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";

const PAGE_SIZE = 25;

/** Waiting addresses come first. Resolved ones stay available, so a decision can be checked. */
export function SenderOnboardingQueue({
  entries,
  busy = false,
  onResolve = undefined,
  sourceNames = new Map(),
}) {
  const announce = useStatusAnnouncement();
  const [showResolved, setShowResolved] = useState(false);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const waiting = entries.filter((entry) => entry.state !== "resolved");
  const resolvedCount = entries.length - waiting.length;
  const listed = showResolved ? entries : waiting;
  const shown = listed.slice(0, limit);
  return (
    <section
      aria-labelledby="sender-onboarding-heading"
      aria-busy={busy ? "true" : undefined}
      className="grid min-w-0 gap-4"
    >
      <header className="grid gap-1">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Source addresses
        </p>
        <h1 className="text-lg font-semibold text-ink" id="sender-onboarding-heading">
          Sender onboarding
        </h1>
        <p className="text-sm text-ink-soft">
          An address waits here from the day it is first seen until you decide on it or on its named
          source. One that you mark as needing investigation waits until you decide on the address
          itself. Time in the queue is not a risk score.
        </p>
        <p className="text-sm font-semibold text-ink">
          {waiting.length} waiting, {resolvedCount} resolved
        </p>
        {resolvedCount === 0 ? null : (
          <Button
            aria-pressed={showResolved}
            className="w-fit"
            onClick={() => {
              const nextShowResolved = !showResolved;
              setShowResolved(nextShowResolved);
              if (nextShowResolved) {
                const shownCount = Math.min(entries.length, limit);
                announce(
                  `Showing resolved addresses. ${shownCount} of ${entries.length} shown (${waiting.length} waiting, ${resolvedCount} resolved).`,
                );
              } else {
                const shownCount = Math.min(waiting.length, limit);
                announce(
                  waiting.length === 0
                    ? "Resolved addresses hidden. No address is waiting for a decision."
                    : `Resolved addresses hidden. ${shownCount} of ${waiting.length} waiting shown.`,
                );
              }
            }}
            size="sm"
            variant="outline"
          >
            Show resolved addresses
          </Button>
        )}
      </header>
      {entries.length === 0 ? (
        <div className={calloutClass()}>
          <h2 className="text-sm font-semibold text-ink">No senders have been detected yet</h2>
          <p className="mt-1 text-sm text-ink-soft">
            The queue will appear after aggregate-report evidence arrives.
          </p>
        </div>
      ) : listed.length === 0 ? (
        <div className={calloutClass()}>
          <h2 className="text-sm font-semibold text-ink">No address is waiting for a decision</h2>
          <p className="mt-1 text-sm text-ink-soft">
            New addresses appear here when a report first shows them.
          </p>
        </div>
      ) : (
        <div className="grid divide-y divide-border border-y border-border">
          {shown.map((entry) => {
            return (
              <article
                aria-label={`Sender ${entry.sourceIp}`}
                className="grid min-w-0 gap-4 bg-surface px-6 py-4 max-md:px-4"
                key={entry.sourceIp}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="font-mono text-sm font-semibold text-ink">
                      <a
                        className="underline decoration-strong underline-offset-2"
                        href={`/sources/${encodeURIComponent(entry.sourceIp)}`}
                      >
                        <code>{entry.sourceIp}</code>
                      </a>
                    </h2>
                    {sourceNames.has(entry.sourceIp) ? (
                      <p className="mt-1 text-xs text-ink-muted">
                        Address of {sourceNames.get(entry.sourceIp)}
                      </p>
                    ) : null}
                    <StatusWord
                      className="mt-1"
                      note={onboardingLabel(entry)}
                      status={onboardingStatus(entry.state)}
                    />
                  </div>
                  <span className="font-mono text-xs text-ink-muted">
                    {String(entry.queueAgeDays)} {entry.queueAgeDays === 1 ? "day" : "days"} in
                    queue
                  </span>
                </div>
                <dl className="grid divide-y divide-border border-y border-border sm:grid-cols-4 sm:divide-x sm:divide-y-0">
                  <div className="py-2 sm:pr-3">
                    <dt className="text-xs text-ink-muted">Authentication</dt>
                    <dd className="mt-1 text-sm text-ink">
                      DKIM {entry.authentication.dkim} - SPF {entry.authentication.spf}
                    </dd>
                  </div>
                  <div className="py-2 sm:px-3">
                    <dt className="text-xs text-ink-muted">Enrichment</dt>
                    <dd className="mt-1 text-sm text-ink">
                      {entry.enrichment.platformName ??
                        entry.enrichment.networkOperator ??
                        entry.enrichment.ptr ??
                        "Unavailable"}
                    </dd>
                  </div>
                  <div className="py-2 sm:px-3">
                    <dt className="text-xs text-ink-muted">Evidence</dt>
                    <dd className="mt-1 text-sm text-ink">
                      {entry.policyDomains.length} policy domain
                      {entry.policyDomains.length === 1 ? "" : "s"} -{" "}
                      {Number(entry.messageCount).toLocaleString("en-GB")} messages
                    </dd>
                  </div>
                  <div className="py-2 sm:pl-3">
                    <dt className="text-xs text-ink-muted">Last state change</dt>
                    <dd className="mt-1 font-mono text-xs text-ink">
                      {formatOperatorTimestamp(entry.stateChangedAt)}
                    </dd>
                  </div>
                </dl>
                <ul className="grid gap-1 text-sm text-ink-soft">
                  {entry.policyDomains.map((evidence) => (
                    <li key={evidence.domain}>
                      {evidence.domain}: {evidence.authentication},{" "}
                      {Number(evidence.messageCount).toLocaleString("en-GB")} messages across{" "}
                      {String(evidence.periodsObserved)} period
                      {evidence.periodsObserved === 1 ? "" : "s"}
                    </li>
                  ))}
                </ul>
                {onResolve === undefined ? null : (
                  <div
                    className="flex flex-wrap gap-2"
                    role="group"
                    aria-label={`Onboarding actions for ${entry.sourceIp}`}
                  >
                    <Button
                      disabled={busy}
                      size="sm"
                      onClick={() =>
                        void onResolve(entry, {
                          kind: "authorized",
                          spfInclude: null,
                        })
                      }
                    >
                      Mark authorized
                    </Button>
                    <Button
                      disabled={busy}
                      onClick={() => void onResolve(entry, { kind: "forwarder" })}
                      size="sm"
                      variant="outline"
                    >
                      Mark forwarder
                    </Button>
                    <Button
                      disabled={busy}
                      onClick={() =>
                        void onResolve(entry, {
                          kind: "needs-investigation",
                        })
                      }
                      size="sm"
                      variant="outline"
                    >
                      Mark needs investigation
                    </Button>
                    <Button
                      disabled={busy}
                      onClick={() => void onResolve(entry, { kind: "unauthorized" })}
                      size="sm"
                      variant="destructive"
                    >
                      Mark unauthorized
                    </Button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
      {listed.length > shown.length ? (
        <Button
          className="w-fit"
          onClick={() => {
            const nextLimit = limit + PAGE_SIZE;
            setLimit(nextLimit);
            const nextShownCount = Math.min(listed.length, nextLimit);
            const remaining = listed.length - nextShownCount;
            announce(
              remaining > 0
                ? `Showing ${nextShownCount} of ${listed.length} addresses (${remaining} left).`
                : `Showing ${nextShownCount} of ${listed.length} addresses.`,
            );
          }}
          size="sm"
          variant="outline"
        >
          Show more ({listed.length - shown.length} left)
        </Button>
      ) : null}
    </section>
  );
}

function onboardingStatus(state) {
  if (state === "resolved") return "ok";
  return "warn";
}

function onboardingLabel({ state, resolution, decision }) {
  if (state === "resolved") return `Resolved: ${sourceDecisionLabel(resolution)}`;
  if (state === "needs-investigation") {
    return decision === "uncategorized"
      ? "Needs investigation"
      : `Needs investigation. Until you decide, its source's decision applies: ${sourceDecisionLabel(decision)}`;
  }
  return "Detected";
}
