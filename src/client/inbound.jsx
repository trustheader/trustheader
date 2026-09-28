import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import {
  InboundCoverageDisclosure,
  InboundExtractionLossDisclosure,
  InboundVerdictQualityBanner,
  inboundExtractionLoss,
} from "./inbound-coverage.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { Button, calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

export const inboundCorrespondentsPath = "/api/v1/inbound/correspondents";

export function inboundCorrespondentsResponse(value) {
  const data = value?.status === "ok" ? value.data : null;
  if (data === null || typeof data !== "object" || !Array.isArray(data.correspondents)) return null;
  return data.correspondents.every(isCorrespondent) &&
    isInboundQuality(data.quality) &&
    inboundExtractionLoss(data.extractionLoss) !== null
    ? data
    : null;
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
        if (!cancelled) {
          setState({
            status: "error",
            detail:
              error instanceof Error ? error.message : "Inbound correspondents are unavailable.",
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [request, retryToken]);

  return (
    <section
      aria-labelledby="inbound-correspondents-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="inbound-correspondents"
      data-v2-dashboard="inbound"
      data-v2-list="inbound"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Inbound analysis
        </p>
        <h1 className="text-lg font-semibold text-ink" id="inbound-correspondents-heading">
          Correspondents
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Observed sender domains are not authenticated identities or ownership claims.
        </p>
      </header>
      <InboundCoverageDisclosure />
      {state.status === "loading" ? (
        <RouteLoadingState label="Loading inbound correspondents" />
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
      {state.status === "ready" ? (
        <InboundVerdictQualityBanner quality={state.data.quality} />
      ) : null}
      {state.status === "ready" ? (
        <InboundExtractionLossDisclosure extractionLoss={state.data.extractionLoss} />
      ) : null}
      {state.status === "ready" && state.data.correspondents.length > 0 ? (
        <InboundSummary correspondents={state.data.correspondents} />
      ) : null}
      {state.status === "ready" && state.data.correspondents.length === 0 ? (
        <WrittenEmptyState
          detail="Configure a provider route and wait for a received copy. No content is retained while the channel waits."
          title="No inbound correspondence yet"
        />
      ) : null}
      {state.status === "ready" && state.data.correspondents.length > 0 ? (
        <CorrespondentList correspondents={state.data.correspondents} />
      ) : null}
    </section>
  );
}

export function InboundSummary({ correspondents }) {
  const summary = correspondents.reduce(
    (current, correspondent) => ({
      observed: current.observed + correspondent.volume,
      forwarded: current.forwarded + correspondent.forwardedVolume,
      list: current.list + correspondent.listVolume,
    }),
    { observed: 0, forwarded: 0, list: 0 },
  );
  const facts = [
    ["Correspondents", correspondents.length],
    ["Retained copies", summary.observed],
    ["Forwarded copies", summary.forwarded],
    ["List traffic", summary.list],
  ];

  return (
    <dl
      className="grid grid-cols-2 divide-x divide-y divide-border border-y border-border bg-surface lg:grid-cols-4 lg:divide-y-0"
      data-inbound-summary="correspondents"
    >
      {facts.map(([label, value]) => (
        <div className="min-w-0 px-6 py-3" key={label}>
          <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            {label}
          </dt>
          <dd className="mt-1 font-mono text-xl font-semibold tabular-nums text-ink">{value}</dd>
        </div>
      ))}
    </dl>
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

export function CorrespondentList({ correspondents }) {
  return (
    <div
      aria-label="Inbound correspondent inventory"
      className="w-full max-w-full overflow-x-auto border-y border-border bg-surface focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
      role="region"
      tabIndex={0}
    >
      <table className="w-full min-w-[48rem] border-collapse text-sm text-ink-soft">
        <caption className="sr-only">Inbound correspondent inventory</caption>
        <thead className="text-left text-xs font-medium text-ink-muted">
          <tr>
            <th className={tableHeadFirstClass} scope="col">
              Domain
            </th>
            <th className={tableHeadClass} scope="col">
              Observed volume
            </th>
            <th className={tableHeadClass} scope="col">
              First seen
            </th>
            <th className={tableHeadClass} scope="col">
              Last seen
            </th>
            <th className={tableHeadClass} scope="col">
              Forwarded
            </th>
            <th className={tableHeadLastClass} scope="col">
              List traffic
            </th>
          </tr>
        </thead>
        <tbody>
          {correspondents.map((correspondent) => (
            <tr
              className="border-t border-border align-top hover:bg-hover"
              data-correspondent={correspondent.domain}
              key={correspondent.domain}
            >
              <th
                className={tableCellFirstClass + " font-mono font-semibold wrap-anywhere"}
                scope="row"
              >
                <a
                  className="text-ink underline decoration-strong underline-offset-4 hover:text-accent focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
                  href={`/inbound/correspondents/${encodeURIComponent(correspondent.domain)}`}
                >
                  {correspondent.domain}
                </a>
                <VerdictMix verdictMix={correspondent.verdictMix} />
                {correspondent.firstContact ? (
                  <span className="mt-1 block text-xs text-ink-muted">First contact</span>
                ) : null}
              </th>
              <td className={tableCellClass}>{correspondent.volume}</td>
              <td className={tableCellClass}>
                {formatOperatorTimestamp(correspondent.firstSeenAt)}
              </td>
              <td className={tableCellClass}>
                {formatOperatorTimestamp(correspondent.lastSeenAt)}
              </td>
              <td className={tableCellClass}>{correspondent.forwardedVolume}</td>
              <td className={tableCellLastClass}>{correspondent.listVolume}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function VerdictMix({ verdictMix }) {
  return (
    <p className="mt-1 font-sans text-xs font-normal text-ink-muted" data-verdict-quality="honest">
      Verdict quality: {verdictMix.pass} pass, {verdictMix.fail} fail, {verdictMix.none} none, and{" "}
      {verdictMix.notAssessable} not assessable. Not-assessable evidence is not counted as pass or
      fail.
    </p>
  );
}

export function WrittenEmptyState({ title, detail }) {
  return (
    <section className={calloutClass()} role="status">
      <h2 className="text-sm font-semibold text-ink">{title}</h2>
      <p className="mt-1 text-sm text-ink-soft">{detail}</p>
    </section>
  );
}

function isInboundQuality(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    ["assessable", "partial", "unavailable", "not-assessable"].includes(value.status) &&
    (Array.isArray(value.channels) || value.qualityState === value.status) &&
    (Array.isArray(value.channels)
      ? value.channels.every(
          (channel) =>
            typeof channel.channelId === "string" &&
            ["assessable", "not-assessable", "unavailable"].includes(channel.status),
        ) &&
        (value.status === "assessable"
          ? value.channels.length > 0 &&
            value.channels.every((channel) => channel.status === "assessable")
          : value.status === "partial"
            ? value.channels.some((channel) => channel.status === "assessable") &&
              value.channels.some((channel) => channel.status !== "assessable")
            : value.status === "unavailable" &&
              value.channels.every((channel) => channel.status !== "assessable")) &&
        Number.isSafeInteger(value.eligiblePass) &&
        Number.isSafeInteger(value.eligibleFail) &&
        Number.isSafeInteger(value.excludedCount) &&
        (value.tenantScore === null || typeof value.tenantScore === "number")
      : value.exclusion !== null &&
        typeof value.exclusion === "object" &&
        typeof value.exclusion.fromScores === "boolean" &&
        typeof value.exclusion.fromRates === "boolean" &&
        value.exclusion.visible === true)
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

const tableHeadClass =
  "h-8 border-b border-border px-2 text-left text-xs font-medium text-ink-muted";
const tableHeadFirstClass = tableHeadClass + " pl-6";
const tableHeadLastClass = tableHeadClass + " pr-6";
const tableCellClass = "h-9 px-2 py-3 text-sm text-ink";
const tableCellFirstClass = tableCellClass + " pl-6 text-left";
const tableCellLastClass = tableCellClass + " pr-6";
