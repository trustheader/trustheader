import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import {
  Button,
  EmptyState,
  ErrorState,
  LoadingState,
  Panel,
  StatusPill,
} from "./design-system.jsx";
import { InboundCoverageDisclosure, InboundVerdictQualityBanner } from "./inbound-coverage.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";

export const inboundCorrespondentsPath = "/api/v1/inbound/correspondents";

export function inboundCorrespondentsResponse(value) {
  const data = value?.status === "ok" ? value.data : null;
  if (data === null || typeof data !== "object" || !Array.isArray(data.correspondents)) return null;
  return data.correspondents.every(isCorrespondent) && isInboundQuality(data.quality) ? data : null;
}

export default function InboundPage({ request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading" });
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    void loadInboundCorrespondents(request)
      .then((data) => {
        if (!cancelled) setState({ status: "ready", data });
      })
      .catch((error) => {
        if (!cancelled)
          setState({
            status: "error",
            detail:
              error instanceof Error ? error.message : "Inbound correspondents are unavailable.",
          });
      });
    return () => {
      cancelled = true;
    };
  }, [request, retryToken]);

  return (
    <section data-screen="inbound-correspondents" aria-labelledby="inbound-correspondents-heading">
      <p className="eyebrow">Inbound analysis</p>
      <h1 id="inbound-correspondents-heading">Correspondents</h1>
      <p>Observed sender domains are not authenticated identities or ownership claims.</p>
      <InboundCoverageDisclosure />
      {state.status === "loading" ? (
        <LoadingState label="Loading inbound correspondents" count={4} />
      ) : null}
      {state.status === "error" ? (
        <ErrorState
          title="Inbound correspondents are unavailable"
          action={
            <Button
              aria-label="Retry loading inbound correspondents"
              onClick={() => setRetryToken((current) => current + 1)}
            >
              Try again
            </Button>
          }
        >
          {state.detail}
        </ErrorState>
      ) : null}
      {state.status === "ready" && state.data.correspondents.length === 0 ? (
        <EmptyState title="No inbound correspondence yet">
          Configure a provider route and wait for a received copy. No content is retained while the
          channel waits.
        </EmptyState>
      ) : null}
      {state.status === "ready" ? (
        <InboundVerdictQualityBanner quality={state.data.quality} />
      ) : null}
      {state.status === "ready" && state.data.correspondents.length > 0 ? (
        <CorrespondentList correspondents={state.data.correspondents} />
      ) : null}
    </section>
  );
}

export async function loadInboundCorrespondents(request = defaultFetch) {
  const response = await request(inboundCorrespondentsPath, {
    headers: { accept: "application/json" },
  });
  const body = await response.json().catch(() => null);
  const data = inboundCorrespondentsResponse(body);
  if (!response.ok || data === null)
    throw new Error(body?.error?.message ?? "Inbound correspondents are unavailable.");
  return data;
}

function isInboundQuality(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    ["assessable", "not-assessable", "unavailable"].includes(value.status) &&
    value.qualityState === value.status &&
    value.exclusion !== null &&
    typeof value.exclusion === "object" &&
    typeof value.exclusion.fromScores === "boolean" &&
    typeof value.exclusion.fromRates === "boolean" &&
    value.exclusion.visible === true
  );
}

export function CorrespondentList({ correspondents }) {
  return (
    <ul className="panel-stack" aria-label="Inbound correspondent inventory">
      {correspondents.map((correspondent) => (
        <li key={correspondent.domain}>
          <Panel data-correspondent={correspondent.domain}>
            <h2>
              <a href={`/inbound/correspondents/${encodeURIComponent(correspondent.domain)}`}>
                {correspondent.domain}
              </a>
            </h2>
            <dl>
              <div>
                <dt>Observed volume</dt>
                <dd>{correspondent.volume}</dd>
              </div>
              <div>
                <dt>First seen</dt>
                <dd>{formatOperatorTimestamp(correspondent.firstSeenAt)}</dd>
              </div>
              <div>
                <dt>Last seen</dt>
                <dd>{formatOperatorTimestamp(correspondent.lastSeenAt)}</dd>
              </div>
              <div>
                <dt>Forwarded</dt>
                <dd>{correspondent.forwardedVolume}</dd>
              </div>
              <div>
                <dt>List traffic</dt>
                <dd>{correspondent.listVolume}</dd>
              </div>
            </dl>
            <VerdictMix verdictMix={correspondent.verdictMix} />
            {correspondent.firstContact ? <StatusPill tone="info">First contact</StatusPill> : null}
          </Panel>
        </li>
      ))}
    </ul>
  );
}

export function VerdictMix({ verdictMix }) {
  return (
    <p data-verdict-quality="honest">
      <strong>Verdict quality:</strong> {verdictMix.pass} pass, {verdictMix.fail} fail,{" "}
      {verdictMix.none} none, and {verdictMix.notAssessable} not assessable. Not-assessable evidence
      is not counted as pass or fail.
    </p>
  );
}

function isCorrespondent(value) {
  const mix = value?.verdictMix;
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.domain === "string" &&
    typeof value.firstSeenAt === "string" &&
    typeof value.lastSeenAt === "string" &&
    Number.isSafeInteger(value.volume) &&
    Number.isSafeInteger(value.forwardedVolume) &&
    Number.isSafeInteger(value.listVolume) &&
    typeof value.firstContact === "boolean" &&
    mix !== null &&
    typeof mix === "object" &&
    ["pass", "fail", "none", "notAssessable"].every((key) => Number.isSafeInteger(mix[key]))
  );
}
