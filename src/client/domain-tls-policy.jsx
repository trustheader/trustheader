import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, EmptyState, ErrorState, Panel, StatCard } from "./design-system.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";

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

  return (
    <section aria-label="MTA-STS effectiveness" data-screen="domain-tls-policy">
      <p className="eyebrow">TLS policy evidence</p>
      <h1>MTA-STS effectiveness for {domain}</h1>
      <p>
        This correlates stored TLS-RPT submissions with policy versions this service published. A
        submission is a sender claim, not proof that the sender fetched a particular policy.
      </p>
      {state.status === "loading" ? <p aria-live="polite">Loading policy evidence…</p> : null}
      {state.status === "error" ? (
        <ErrorState
          title="TLS policy evidence could not load"
          action={
            <Button aria-label="Retry loading TLS policy evidence" onClick={retry}>
              Try again
            </Button>
          }
        >
          <p>{state.message}</p>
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
        <p>The tenant-scoped response did not match this domain.</p>
      </ErrorState>
    );
  }
  if (data.evidenceAvailability === "no-reports") {
    return (
      <EmptyState title="No TLS reports to correlate">
        <p>
          Unknown: no TLS-RPT submissions were observed. Missing reports are not evidence that a
          testing policy is ready to enforce.
        </p>
      </EmptyState>
    );
  }
  return (
    <div data-policy-evidence={data.evidenceAvailability}>
      <section className="state-grid" aria-label="TLS policy failure categories">
        <StatCard
          label="MTA-STS policy-attributable failures"
          value={formatCount(data.failureSummary.policyAttributable)}
        />
        <StatCard
          label="TLS delivery-path failures"
          value={formatCount(data.failureSummary.deliveryPath)}
        />
        <StatCard
          label="Unrelated policy-family failures"
          value={formatCount(data.failureSummary.unrelatedPolicy)}
        />
        <StatCard label="Unknown failures" value={formatCount(data.failureSummary.unknown)} />
      </section>
      <Panel aria-label="Testing to enforce evidence">
        <h2>{enforceHeading(data.testingToEnforce.state)}</h2>
        {data.testingToEnforce.reasons.map((reason) => (
          <p key={reason}>{reason}</p>
        ))}
      </Panel>
      <Panel aria-label="Served MTA-STS policy versions">
        <h2>Served policy versions</h2>
        <table>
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
      </Panel>
      <Panel aria-label="TLS report policy correlation">
        <h2>Reported periods and candidate policies</h2>
        <p className="muted">
          Overlapping cache windows are shown as ambiguous; this view never guesses an exact policy
          version from timing alone.
        </p>
        <table>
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
      </Panel>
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

function formatTimestamp(value) {
  return formatOperatorTimestamp(value);
}

function formatPeriod(start, end) {
  return `${new Date(start * 1_000).toLocaleDateString()} – ${new Date(end * 1_000).toLocaleDateString()}`;
}

function formatDuration(seconds) {
  const days = seconds / 86_400;
  return Number.isInteger(days) ? `${days} day${days === 1 ? "" : "s"}` : `${seconds} seconds`;
}

function formatCount(value) {
  return new Intl.NumberFormat().format(value);
}
