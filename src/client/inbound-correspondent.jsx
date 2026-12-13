import { StatusWord } from "@m7kni/ui";
import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { useInboundChannelLabels } from "./inbound-channel-labels.js";
import { InboundEvidenceNotes, InboundSubnav, inboundExtractionLoss } from "./inbound-coverage.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { Button, calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

export const inboundPosturePath = "/api/v1/inbound/posture";

export function inboundCorrespondentPath(domain) {
  return `/api/v1/inbound/correspondents/${encodeURIComponent(domain)}`;
}

export async function loadCorrespondentPosture(domain, request = defaultFetch, signal = undefined) {
  const response = await request(inboundPosturePath, {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok" || !Array.isArray(body.data?.postures)) {
    throw new Error(body?.error?.message ?? "Correspondent posture is unavailable.");
  }
  const normalized = domain.trim().toLowerCase();
  const match = body.data.postures.find(
    (entry) =>
      isCorrespondentPosture(entry) &&
      entry.correspondentDomain.trim().toLowerCase() === normalized,
  );
  return match ?? null;
}

export function retryInboundCorrespondent(setState, setRetryToken) {
  setState({ status: "loading" });
  setRetryToken((current) => current + 1);
}

export default function InboundCorrespondentPage({ domain, request = defaultFetch }) {
  const [state, setState] = useState(
    /** @type {{status:string,data?:{correspondent:object,quality:object,extractionLoss:object},detail?:string}} */ ({
      status: "loading",
    }),
  );
  const [postureState, setPostureState] = useState({ status: "loading", posture: null });
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const controller = new globalThis.AbortController();
    void request(inboundCorrespondentPath(domain), {
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (
          !response.ok ||
          body?.status !== "ok" ||
          body.data?.correspondent == null ||
          inboundExtractionLoss(body.data?.extractionLoss) === null
        ) {
          throw new Error(body?.error?.message ?? "Inbound correspondent evidence is unavailable.");
        }
        if (!cancelled) setState({ status: "ready", data: body.data });
      })
      .catch((error) => {
        if (!cancelled && error?.name !== "AbortError")
          setState({
            status: "error",
            detail:
              error instanceof Error
                ? error.message
                : "Inbound correspondent evidence is unavailable.",
          });
      });
    setPostureState({ status: "loading", posture: null });
    void loadCorrespondentPosture(domain, request, controller.signal)
      .then((posture) => {
        if (!cancelled) setPostureState({ status: "ready", posture });
      })
      .catch((error) => {
        if (!cancelled && error?.name !== "AbortError") {
          setPostureState({ status: "error", posture: null });
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [domain, request, retryToken]);

  return (
    <section
      aria-labelledby="inbound-correspondent-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="inbound-correspondent"
      data-v2-detail="inbound-correspondent"
      data-v2-list="inbound-correspondent"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <a
          className="mb-1 w-fit text-sm font-medium text-ink underline decoration-strong underline-offset-4 hover:text-primary focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
          href="/inbound"
        >
          Back to correspondents
        </a>
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Inbound analysis
        </p>
        <h1 className="text-lg font-semibold text-ink" id="inbound-correspondent-heading">
          Correspondent: <span className="font-mono text-base">{domain}</span>
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Retained header evidence only. Coverage is incomplete and this does not prove ownership.
        </p>
      </header>
      <InboundSubnav current="correspondents" />
      <InboundCorrespondentState
        state={state}
        onRetry={() => retryInboundCorrespondent(setState, setRetryToken)}
      />
      {state.status === "ready" ? (
        <CorrespondentEvidence
          correspondent={state.data.correspondent}
          extractionLoss={state.data.extractionLoss}
          postureState={postureState}
          quality={state.data.quality}
          request={request}
        />
      ) : (
        <InboundEvidenceNotes />
      )}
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
          <Button aria-label="Try again to load correspondent evidence" onClick={onRetry}>
            Try again
          </Button>
        }
      >
        {state.detail}
      </ErrorState>
    );
  return null;
}

export function CorrespondentEvidence({
  correspondent,
  extractionLoss,
  postureState = undefined,
  quality,
  request = defaultFetch,
}) {
  const arcEvidence = Array.isArray(correspondent.arcEvidence) ? correspondent.arcEvidence : [];
  const channelDirectory = useInboundChannelLabels(request, Boolean(quality?.channels?.length));
  return (
    <div className="grid gap-6">
      <CorrespondentFacts correspondent={correspondent} evidenceCount={arcEvidence.length} />
      <InboundEvidenceNotes
        channelDirectory={channelDirectory}
        extractionLoss={extractionLoss}
        quality={quality}
      />
      <section
        aria-label="Correspondent verdict quality"
        className="border-y border-border bg-surface px-6 py-4"
      >
        <h2 className="text-sm font-semibold text-ink">Verdict quality</h2>
        <VerdictMix verdictMix={correspondent.verdictMix} />
      </section>
      <CorrespondentPostureSection postureState={postureState} />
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

function CorrespondentFacts({ correspondent, evidenceCount }) {
  const facts = [
    [
      "Retained copies",
      Number.isSafeInteger(correspondent.volume) && correspondent.volume >= 0
        ? correspondent.volume
        : "Unavailable",
    ],
    [
      "First retained",
      typeof correspondent.firstSeenAt === "string" &&
      Number.isFinite(Date.parse(correspondent.firstSeenAt))
        ? formatOperatorTimestamp(correspondent.firstSeenAt)
        : "Unavailable",
    ],
    [
      "Last retained",
      typeof correspondent.lastSeenAt === "string" &&
      Number.isFinite(Date.parse(correspondent.lastSeenAt))
        ? formatOperatorTimestamp(correspondent.lastSeenAt)
        : "Unavailable",
    ],
    ["Header snapshots", evidenceCount],
    ["First-contact evidence", correspondent.firstContact ? "Present" : "Not retained"],
  ];
  return (
    <dl
      className="grid grid-cols-2 divide-x divide-y divide-border border-y border-border bg-surface lg:grid-cols-5 lg:divide-y-0"
      data-first-contact-evidence={correspondent.firstContact ? "present" : "not-retained"}
      data-inbound-facts="correspondent"
    >
      {facts.map(([label, value]) => (
        <div className="min-w-0 px-5 py-3" key={label}>
          <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            {label}
          </dt>
          <dd className="mt-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-mono text-xs font-medium tabular-nums text-ink">
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function VerdictMix({ verdictMix }) {
  const notAssessable = verdictMix?.notAssessable ?? 0;
  return (
    <p className="mt-2 text-sm text-ink-soft" data-verdict-quality="honest">
      <StatusWord
        status={notAssessable > 0 ? "warn" : "info"}
        label={
          notAssessable > 0 ? "Includes not-assessable evidence" : "No not-assessable evidence"
        }
      />{" "}
      {verdictMix?.pass ?? 0} pass, {verdictMix?.fail ?? 0} fail, {verdictMix?.none ?? 0} none, and{" "}
      {notAssessable} not assessable. Not-assessable evidence is excluded from pass and fail totals.
    </p>
  );
}

function WrittenEmptyState() {
  return (
    <div
      className={calloutClass({ surface: "none", density: "none", className: "mt-3 py-2 pl-4" })}
      role="status"
    >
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
              List-ID domains
            </th>
            <th className="border-b border-border px-2 py-2 text-left" scope="col">
              Posture treatment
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
                {Array.isArray(item.listIdDomains) ? item.listIdDomains.length : 0}
              </td>
              <td className="px-2 py-3">{postureExclusionLabel(item.postureExclusion)}</td>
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

function CorrespondentPostureSection({ postureState }) {
  const posture = postureState?.status === "ready" ? postureState.posture : null;
  return (
    <section
      aria-label="Correspondent posture"
      className="grid gap-3 border-y border-border bg-surface px-6 py-4"
      data-correspondent-posture={
        posture !== null ? "available" : (postureState?.status ?? "unavailable")
      }
    >
      <h2 className="text-sm font-semibold text-ink">Observed posture</h2>
      {postureState?.status === "loading" ? (
        <p className="text-sm text-ink-soft" role="status">
          Loading correspondent posture assessment…
        </p>
      ) : posture !== null ? (
        <>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div>
              <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                Score
              </dt>
              <dd className="mt-1 font-mono text-sm font-semibold text-ink">
                {posture.score === null
                  ? "Unavailable"
                  : `${String(Math.round(posture.score))}/100`}
              </dd>
            </div>
            <div>
              <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                DMARC
              </dt>
              <dd className="mt-1 font-mono text-xs text-ink">
                {posture.dmarcRecordValidity} · {posture.dmarcPolicyStrength}
              </dd>
            </div>
            <div>
              <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                MTA-STS
              </dt>
              <dd className="mt-1 font-mono text-xs text-ink">{posture.mtaStsState}</dd>
            </div>
            <div>
              <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                Assessed
              </dt>
              <dd className="mt-1 font-mono text-xs text-ink">
                {formatOperatorTimestamp(posture.assessedAt)}
              </dd>
            </div>
          </dl>
          {posture.regressionDetected ? (
            <p className="text-xs font-medium text-warn" role="status">
              Posture regression detected compared with the previous assessment
              {posture.previousScore === null
                ? "."
                : ` (previous score ${String(Math.round(posture.previousScore))}).`}
            </p>
          ) : null}
        </>
      ) : postureState?.status === "ready" ? (
        <p className="text-sm text-ink-soft">
          No completed correspondent posture assessment has been recorded for this domain yet.
        </p>
      ) : (
        <p className="text-sm text-ink-soft">
          Posture assessment is unavailable until a completed correspondent assessment is returned.
        </p>
      )}
    </section>
  );
}

function isCorrespondentPosture(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.correspondentDomain === "string" &&
    typeof value.assessedAt === "string" &&
    typeof value.dmarcRecordValidity === "string" &&
    typeof value.dmarcPolicyStrength === "string" &&
    typeof value.mtaStsState === "string" &&
    (value.score === null || (typeof value.score === "number" && Number.isFinite(value.score))) &&
    (value.previousScore === null ||
      (typeof value.previousScore === "number" && Number.isFinite(value.previousScore))) &&
    typeof value.regressionDetected === "boolean"
  );
}

function postureExclusionLabel(value) {
  switch (value) {
    case "forwarded":
      return "Excluded from observed posture (forwarded copy)";
    case "list":
      return "Excluded from observed posture (list traffic)";
    case "forwarded-and-list":
      return "Excluded from observed posture (forwarded list traffic)";
    default:
      return "Excluded from observed posture";
  }
}
