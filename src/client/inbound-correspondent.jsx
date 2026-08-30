import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { InboundCoverageDisclosure, InboundVerdictQualityBanner } from "./inbound-coverage.jsx";
import { EmptyState, ErrorState, LoadingState, Panel, StatusPill } from "./design-system.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";

export function inboundCorrespondentPath(domain) {
  return `/api/v1/inbound/correspondents/${encodeURIComponent(domain)}`;
}

export default function InboundCorrespondentPage({ domain, request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading" });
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
  }, [domain, request]);

  return (
    <section data-screen="inbound-correspondent" aria-labelledby="inbound-correspondent-heading">
      <p className="eyebrow">Inbound analysis</p>
      <h1 id="inbound-correspondent-heading">Correspondent: {domain}</h1>
      <p>
        This is headers-derived evidence only. It does not retain message content or prove ownership
        of this domain.
      </p>
      <InboundCoverageDisclosure />
      {state.status === "loading" ? (
        <LoadingState label="Loading correspondent evidence" count={3} />
      ) : null}
      {state.status === "error" ? (
        <ErrorState title="Correspondent evidence is unavailable">{state.detail}</ErrorState>
      ) : null}
      {state.status === "ready" ? (
        <CorrespondentEvidence
          correspondent={state.data.correspondent}
          quality={state.data.quality}
        />
      ) : null}
    </section>
  );
}

export function CorrespondentEvidence({ correspondent, quality }) {
  const arcEvidence = Array.isArray(correspondent.arcEvidence) ? correspondent.arcEvidence : [];
  return (
    <>
      <InboundVerdictQualityBanner quality={quality} />
      <Panel aria-label="Correspondent verdict quality">
        <h2>Verdict quality</h2>
        <VerdictMix verdictMix={correspondent.verdictMix} />
      </Panel>
      <Panel aria-label="Correspondent posture">
        <h2>Observed posture</h2>
        <p>
          Posture assessment is unavailable until a completed correspondent assessment is returned.
        </p>
      </Panel>
      <Panel aria-label="Header-derived evidence">
        <h2>Header-derived evidence</h2>
        {arcEvidence.length === 0 ? (
          <EmptyState title="No retained header evidence">
            This screen does not recover a message body or subject.
          </EmptyState>
        ) : (
          <EvidenceList evidence={arcEvidence} />
        )}
      </Panel>
    </>
  );
}

function VerdictMix({ verdictMix }) {
  const notAssessable = verdictMix?.notAssessable ?? 0;
  return (
    <p data-verdict-quality="honest">
      <StatusPill tone={notAssessable > 0 ? "warn" : "neutral"}>
        {notAssessable > 0 ? "Includes not-assessable evidence" : "No assessable verdict recorded"}
      </StatusPill>{" "}
      {verdictMix?.pass ?? 0} pass, {verdictMix?.fail ?? 0} fail, {verdictMix?.none ?? 0} none, and{" "}
      {notAssessable} not assessable. Not-assessable evidence is excluded from pass and fail totals.
    </p>
  );
}

function EvidenceList({ evidence }) {
  return (
    <ul className="panel-stack">
      {evidence.map((item, index) => (
        <li key={`${item.receivedAt ?? "evidence"}-${index}`}>
          <dl>
            <div>
              <dt>Received</dt>
              <dd>
                {typeof item.receivedAt === "string"
                  ? formatOperatorTimestamp(item.receivedAt)
                  : "Unavailable"}
              </dd>
            </div>
            <div>
              <dt>Authentication-result entries</dt>
              <dd>
                {Array.isArray(item.authenticationResults) ? item.authenticationResults.length : 0}
              </dd>
            </div>
            <div>
              <dt>ARC seals</dt>
              <dd>{Array.isArray(item.seals) ? item.seals.length : 0}</dd>
            </div>
          </dl>
          <p>
            Only allowlisted header-derived metadata is shown. No body, subject, or address local
            part is available.
          </p>
        </li>
      ))}
    </ul>
  );
}
