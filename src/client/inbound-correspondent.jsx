import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { InboundCoverageDisclosure, InboundVerdictQualityBanner } from "./inbound-coverage.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { Button, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

export function inboundCorrespondentPath(domain) {
  return `/api/v1/inbound/correspondents/${encodeURIComponent(domain)}`;
}

export function retryInboundCorrespondent(setState, setRetryToken) {
  setState({ status: "loading" });
  setRetryToken((current) => current + 1);
}

export default function InboundCorrespondentPage({ domain, request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading" });
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void request(inboundCorrespondentPath(domain), { headers: { accept: "application/json" } })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (!response.ok || body?.status !== "ok" || body.data?.correspondent == null) {
          throw new Error(body?.error?.message ?? "Inbound correspondent evidence is unavailable.");
        }
        if (!cancelled) setState({ status: "ready", data: body.data });
      })
      .catch((error) => {
        if (!cancelled)
          setState({
            status: "error",
            detail:
              error instanceof Error
                ? error.message
                : "Inbound correspondent evidence is unavailable.",
          });
      });
    return () => {
      cancelled = true;
    };
  }, [domain, request, retryToken]);

  return (
    <section
      aria-labelledby="inbound-correspondent-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="inbound-correspondent"
      data-v2-list="inbound-correspondent"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Inbound analysis
        </p>
        <h1 className="text-lg font-semibold text-ink" id="inbound-correspondent-heading">
          Correspondent: <span className="font-mono text-base">{domain}</span>
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          This is headers-derived evidence only. It does not retain message content or prove
          ownership of this domain.
        </p>
      </header>
      <InboundCoverageDisclosure />
      <InboundCorrespondentState
        state={state}
        onRetry={() => retryInboundCorrespondent(setState, setRetryToken)}
      />
      {state.status === "ready" ? (
        <CorrespondentEvidence
          correspondent={state.data.correspondent}
          quality={state.data.quality}
        />
      ) : null}
    </section>
  );
}

export function InboundCorrespondentState({ state, onRetry }) {
  if (state.status === "loading")
    return <RouteLoadingState label="Loading correspondent evidence" />;
  if (state.status === "error")
    return (
      <ErrorState
        title="Correspondent evidence is unavailable"
        action={
          <Button aria-label="Retry loading correspondent evidence" onClick={onRetry}>
            Try again
          </Button>
        }
      >
        {state.detail}
      </ErrorState>
    );
  return null;
}

export function CorrespondentEvidence({ correspondent, quality }) {
  const arcEvidence = Array.isArray(correspondent.arcEvidence) ? correspondent.arcEvidence : [];
  return (
    <div className="grid gap-6">
      <InboundVerdictQualityBanner quality={quality} />
      <section
        aria-label="Correspondent verdict quality"
        className="border-y border-border bg-surface px-6 py-4"
      >
        <h2 className="text-sm font-semibold text-ink">Verdict quality</h2>
        <VerdictMix verdictMix={correspondent.verdictMix} />
      </section>
      <section
        aria-label="Correspondent posture"
        className="border-y border-border bg-surface px-6 py-4"
      >
        <h2 className="text-sm font-semibold text-ink">Observed posture</h2>
        <p className="mt-1 text-sm text-ink-soft">
          Posture assessment is unavailable until a completed correspondent assessment is returned.
        </p>
      </section>
      <section
        aria-label="Header-derived evidence"
        className="border-y border-border bg-surface px-6 py-4"
      >
        <h2 className="text-sm font-semibold text-ink">Header-derived evidence</h2>
        {arcEvidence.length === 0 ? <WrittenEmptyState /> : <EvidenceList evidence={arcEvidence} />}
      </section>
    </div>
  );
}

function VerdictMix({ verdictMix }) {
  const notAssessable = verdictMix?.notAssessable ?? 0;
  return (
    <p className="mt-2 text-sm text-ink-soft" data-verdict-quality="honest">
      <span
        className={`font-mono text-xs font-semibold ${notAssessable > 0 ? "text-warn" : "text-ink-muted"}`}
      >
        {notAssessable > 0 ? "◆ Includes not-assessable evidence" : "○ No not-assessable evidence"}
      </span>{" "}
      {verdictMix?.pass ?? 0} pass, {verdictMix?.fail ?? 0} fail, {verdictMix?.none ?? 0} none, and{" "}
      {notAssessable} not assessable. Not-assessable evidence is excluded from pass and fail totals.
    </p>
  );
}

function WrittenEmptyState() {
  return (
    <div className="mt-3 border-l-2 border-strong py-2 pl-4" role="status">
      <h3 className="text-sm font-semibold text-ink">No retained header evidence</h3>
      <p className="mt-1 text-sm text-ink-soft">
        This screen does not recover a message body or subject.
      </p>
    </div>
  );
}

function EvidenceList({ evidence }) {
  return (
    <div
      aria-label="Scrollable header-derived evidence"
      className="mt-3 w-full max-w-full overflow-x-auto focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
      role="region"
      tabIndex={0}
    >
      <table className="w-full min-w-[36rem] border-collapse text-sm text-ink-soft">
        <caption className="sr-only">Header-derived evidence</caption>
        <thead className="text-left text-xs font-medium text-ink-muted">
          <tr>
            <th className="border-b border-border px-2 py-2 text-left" scope="col">
              Received
            </th>
            <th className="border-b border-border px-2 py-2 text-left" scope="col">
              Authentication-result entries
            </th>
            <th className="border-b border-border px-2 py-2 text-left" scope="col">
              ARC seals
            </th>
            <th className="border-b border-border px-2 py-2 text-left" scope="col">
              Disclosure
            </th>
          </tr>
        </thead>
        <tbody>
          {evidence.map((item, index) => (
            <tr
              className="border-t border-border align-top"
              key={`${item.receivedAt ?? "evidence"}-${index}`}
            >
              <td className="px-2 py-3">
                {typeof item.receivedAt === "string"
                  ? formatOperatorTimestamp(item.receivedAt)
                  : "Unavailable"}
              </td>
              <td className="px-2 py-3">
                {Array.isArray(item.authenticationResults) ? item.authenticationResults.length : 0}
              </td>
              <td className="px-2 py-3">{Array.isArray(item.seals) ? item.seals.length : 0}</td>
              <td className="px-2 py-3">
                Only allowlisted header-derived metadata is shown. No body, subject, or address
                local part is available.
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
