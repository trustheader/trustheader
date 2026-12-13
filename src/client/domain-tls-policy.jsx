import { StatusWord } from "@m7kni/ui";
import { InfoIcon, WarningIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { Button, calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

export function domainTlsPolicyHref(domain) {
  return `/api/v1/tls-policy-effectiveness?policyDomain=${encodeURIComponent(domain)}`;
}

export default function DomainTlsPolicyPage({ domain, request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading" });
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    const normalized = domain?.trim().toLowerCase() ?? "";
    if (normalized === "") {
      setState({ status: "error", message: "The monitored domain is invalid." });
      return undefined;
    }
    const controller = new AbortController();
    let cancelled = false;
    setState({ status: "loading" });
    void request(domainTlsPolicyHref(normalized), {
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (!response.ok || body?.status !== "ok" || !validEffectiveness(body.data)) {
          throw new Error(body?.error?.message ?? "TLS policy evidence could not be loaded.");
        }
        if (!cancelled) setState({ status: "ready", data: body.data });
      })
      .catch((error) => {
        if (cancelled || error?.name === "AbortError") return;
        setState({
          status: "error",
          message:
            error instanceof Error ? error.message : "TLS policy evidence could not be loaded.",
        });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [domain, request, retryToken]);

  const retry = () => setRetryToken((current) => current + 1);
  const title = `MTA-STS effectiveness for ${domain}`;
  return (
    <section
      aria-labelledby="domain-tls-policy-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="domain-tls-policy"
      data-v2-explorer="domain-tls-policy"
    >
      <header className="border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          TLS policy evidence
        </p>
        <h1 className="mt-1 text-lg font-semibold" id="domain-tls-policy-heading">
          {title}
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          This correlates stored TLS-RPT submissions with policy versions this service published. A
          submission is a sender claim, not proof that the sender fetched a particular policy.
        </p>
      </header>
      {state.status === "loading" ? <RouteLoadingState label="Loading policy evidence" /> : null}
      {state.status === "error" ? (
        <ErrorState
          title="TLS policy evidence could not load"
          action={
            <Button aria-label="Retry loading TLS policy evidence" onClick={retry}>
              Try again
            </Button>
          }
        >
          {state.message}
        </ErrorState>
      ) : null}
      {state.status === "ready" ? (
        <TlsPolicyEffectiveness domain={domain} data={state.data} onRetry={retry} />
      ) : null}
    </section>
  );
}

export function TlsPolicyEffectiveness({ domain, data, onRetry = undefined }) {
  if (!validEffectiveness(data) || data.policyDomain !== domain) {
    return (
      <ErrorState
        title="TLS policy evidence could not be read"
        action={
          typeof onRetry === "function" ? (
            <Button aria-label="Retry loading TLS policy evidence" onClick={onRetry}>
              Try again
            </Button>
          ) : null
        }
      >
        The tenant-scoped response did not match this domain.
      </ErrorState>
    );
  }
  if (data.evidenceAvailability === "no-reports") {
    return (
      <section className={calloutClass()} role="status">
        <div className="flex items-start gap-2">
          <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ink-muted" />
          <div>
            <h2 className="text-sm font-semibold">No TLS reports to correlate</h2>
            <p className="mt-1 text-sm text-ink-soft">
              Unknown: no TLS-RPT submissions were observed. Missing reports are not evidence that a
              testing policy is ready to enforce.
            </p>
          </div>
        </div>
      </section>
    );
  }
  return (
    <div className="grid min-w-0 gap-6" data-v2-evidence="tls-policy">
      <dl className="grid min-w-0 grid-cols-1 border-y border-border bg-surface sm:grid-cols-2 xl:grid-cols-4">
        <Metric
          label="MTA-STS policy-attributable failures"
          value={formatCount(data.failureSummary.policyAttributable)}
        />
        <Metric
          label="TLS delivery-path failures"
          value={formatCount(data.failureSummary.deliveryPath)}
        />
        <Metric
          label="Unrelated policy-family failures"
          value={formatCount(data.failureSummary.unrelatedPolicy)}
        />
        <Metric label="Unknown failures" value={formatCount(data.failureSummary.unknown)} />
      </dl>
      <section
        className="border-y border-border bg-surface px-6 py-4"
        aria-label="Testing to enforce evidence"
      >
        <h2 className="text-base font-semibold">{enforceHeading(data.testingToEnforce.state)}</h2>
        <ReadinessState state={data.testingToEnforce.state} />
        <div className="mt-2 grid gap-2 text-sm text-ink-soft">
          {data.testingToEnforce.reasons.map((reason) => (
            <p key={reason}>{reason}</p>
          ))}
        </div>
      </section>
      <TableRegion label="Scrollable served MTA-STS policy versions table">
        <table>
          <caption>Served MTA-STS policy versions</caption>
          <thead>
            <tr>
              <th scope="col">Policy ID</th>
              <th scope="col">Mode</th>
              <th scope="col">Published</th>
              <th scope="col">Maximum cache age</th>
            </tr>
          </thead>
          <tbody>
            {data.servedPolicies.map((policy) => (
              <tr key={`${policy.policyId}:${policy.publishedAt}`}>
                <th scope="row">{policy.policyId}</th>
                <td>{modeLabel(policy.mode)}</td>
                <td>{formatTimestamp(policy.publishedAt)}</td>
                <td>{formatDuration(policy.maxAge)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableRegion>
      <TableRegion label="Scrollable TLS report policy correlation table">
        <table>
          <caption>Reported periods and candidate policies</caption>
          <thead>
            <tr>
              <th scope="col">Reporter</th>
              <th scope="col">Period</th>
              <th scope="col">Reported policy</th>
              <th scope="col">Candidate version</th>
              <th scope="col">Successful</th>
              <th scope="col">Failed</th>
            </tr>
          </thead>
          <tbody>
            {data.periods.map((period) => (
              <tr key={`${period.reportId}:${period.policyType}`}>
                <th scope="row">{period.reporter}</th>
                <td>{formatPeriod(period.periodStart, period.periodEnd)}</td>
                <td>{period.policyType}</td>
                <td>{candidateLabel(period)}</td>
                <td>{formatCount(period.successfulSessions)}</td>
                <td>{formatCount(period.failedSessions)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableRegion>
      {data.failures.length === 0 ? null : (
        <TableRegion label="Scrollable classified TLS policy failures table">
          <table>
            <caption>Classified TLS-RPT failures</caption>
            <thead>
              <tr>
                <th scope="col">Result type</th>
                <th scope="col">Classification</th>
                <th scope="col">Failed sessions</th>
              </tr>
            </thead>
            <tbody>
              {data.failures.map((failure, index) => (
                <tr key={`${failure.resultType}:${failure.category}:${String(index)}`}>
                  <th scope="row">
                    <code>{failure.resultType}</code>
                  </th>
                  <td>{failureCategoryLabel(failure.category)}</td>
                  <td>{formatCount(failure.failedSessions)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableRegion>
      )}
      <p className="flex gap-2 text-sm text-ink-soft">
        <WarningIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warn" />
        Overlapping cache windows are shown as ambiguous; this view never guesses an exact policy
        version from timing alone.
      </p>
    </div>
  );
}

function ReadinessState({ state }) {
  const label = enforceHeading(state);
  if (state === "not-ready") return <StatusWord note={label} status="fail" />;
  if (state === "ready-to-enforce" || state === "already-enforced")
    return <StatusWord note={label} status="ok" />;
  return <p className="mt-2 text-sm text-ink-soft">○ {label}</p>;
}
function Metric({ label, value }) {
  return (
    <div className="border-b border-border px-6 py-4 last:border-b-0 sm:border-r sm:last:border-r-0 xl:border-b-0">
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="mt-1 font-mono text-lg font-semibold">{value}</dd>
    </div>
  );
}
function TableRegion({ label, children }) {
  return (
    <div
      aria-label={label}
      className="w-full max-w-full overflow-x-auto border-y border-border bg-surface focus-visible:outline-1 focus-visible:outline-ring focus-visible:ring-3 focus-visible:ring-ring/50 [&_table]:min-w-[42rem] [&_table]:w-full [&_table]:border-collapse [&_table]:text-ink-soft [&_caption]:sr-only [&_th]:h-8 [&_th]:px-3 [&_th]:text-left [&_th]:text-xs [&_th]:font-medium [&_thead_th]:text-ink-muted [&_tbody_th]:text-ink [&_td]:h-10 [&_td]:px-3 [&_td]:text-sm [&_tbody_tr]:border-t [&_tbody_tr]:border-border"
      role="region"
      tabIndex={0}
    >
      {children}
    </div>
  );
}
function validEffectiveness(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.policyDomain === "string" &&
    ["available", "ambiguous", "not-served", "no-reports"].includes(value.evidenceAvailability) &&
    Array.isArray(value.servedPolicies) &&
    Array.isArray(value.periods) &&
    Array.isArray(value.failures) &&
    value.failureSummary !== null &&
    typeof value.failureSummary === "object" &&
    value.testingToEnforce !== null &&
    typeof value.testingToEnforce === "object" &&
    Array.isArray(value.testingToEnforce.reasons)
  );
}
function enforceHeading(state) {
  if (state === "ready-to-enforce") return "Ready to enforce";
  if (state === "not-ready") return "Not ready to enforce";
  if (state === "already-enforced") return "Already enforcing";
  return "Enforcement readiness unknown";
}
function modeLabel(mode) {
  if (mode === "testing") return "Testing";
  if (mode === "enforce") return "Enforce";
  return "None";
}
function candidateLabel(period) {
  if (period.attribution === "not-served") return "No served candidate";
  const candidates = period.candidatePolicies
    .map((candidate) => `${candidate.policyId} (${modeLabel(candidate.mode)})`)
    .join(", ");
  return period.attribution === "ambiguous" ? `Ambiguous: ${candidates}` : candidates;
}
function failureCategoryLabel(category) {
  if (category === "mta-sts-policy") return "MTA-STS policy-attributable";
  if (category === "delivery-path") return "TLS delivery-path";
  if (category === "unrelated-policy") return "Unrelated policy family";
  return "Unknown";
}
function formatTimestamp(value) {
  return formatOperatorTimestamp(value);
}
function formatPeriod(start, end) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  return `${formatter.format(new Date(start * 1_000))} – ${formatter.format(new Date(end * 1_000))} UTC`;
}
function formatDuration(seconds) {
  const days = seconds / 86_400;
  return Number.isInteger(days) ? `${days} day${days === 1 ? "" : "s"}` : `${seconds} seconds`;
}
function formatCount(value) {
  return new Intl.NumberFormat().format(value);
}
