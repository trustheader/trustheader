import {
  domainHealthGlyph,
  domainHealthState,
  domainHealthStateCopy,
  externalAuthorizationCopy,
  formatObservationTime,
  healthCountCopy,
  needsManualVerification,
  verificationCopy,
} from "./model.js";

const actionClass =
  "min-h-0 border border-border bg-raised px-3 py-1.5 text-sm font-medium text-ink hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
const rowLinkClass =
  "min-h-0 border-0 bg-transparent p-0 text-sm font-medium text-ink underline decoration-border hover:decoration-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";

export function DomainHealthIndicator({ health }) {
  const state = domainHealthState(health);
  const stateName = domainHealthStateCopy[state];
  if (health === null || health === undefined)
    return (
      <span
        className="inline-flex items-center gap-2 text-ink-muted"
        data-health-state="attention"
        data-domain-health-state={state}
        role="group"
        aria-label={`Domain health: ${stateName}`}
      >
        <span aria-hidden="true">{domainHealthGlyph(health)}</span>
        <span data-domain-health-field="state" aria-label={`Health state: ${stateName}`}>
          Not yet checked
        </span>
      </span>
    );
  const fields = [
    [
      "verification",
      "Verification",
      verificationCopy[health.status] ?? "Unknown",
      `Verification state: ${verificationCopy[health.status] ?? "Unknown"}`,
    ],
    [
      "freshness",
      "Freshness",
      health.isStale ? "Stale" : "Current",
      `Check freshness: ${health.isStale ? "Stale" : "Current"}`,
    ],
    [
      "observation",
      "Last DNS check",
      formatObservationTime(health.observedAt),
      `Last DNS check: ${formatObservationTime(health.observedAt)}`,
    ],
    [
      "threshold",
      "Staleness threshold",
      `Stale after ${health.staleAfterHours} hours`,
      `Staleness threshold: ${health.staleAfterHours} hours`,
    ],
    [
      "action-count",
      "Records needing action",
      healthCountCopy(health.actionNeededCount, "record needs action", "records need action"),
      `Records needing action: ${health.actionNeededCount}`,
    ],
    [
      "unchecked-count",
      "Records not checked",
      healthCountCopy(
        health.uncheckedCount,
        "record could not be checked",
        "records could not be checked",
      ),
      `Records that could not be checked: ${health.uncheckedCount}`,
    ],
  ];
  if (health.externalAuthorization?.status)
    fields.push([
      "external-authorization",
      "External authorisation",
      externalAuthorizationCopy[health.externalAuthorization.status] ?? "Unknown",
      `External authorisation: ${externalAuthorizationCopy[health.externalAuthorization.status] ?? "Unknown"}`,
    ]);
  return (
    <div
      className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-2 text-xs text-ink-muted"
      data-health-state={needsManualVerification(health) ? "attention" : "healthy"}
      data-domain-health-state={state}
      role="group"
      aria-label={`Domain health: ${stateName}`}
    >
      <div className="col-span-2 flex items-center gap-2 font-medium text-ink">
        <span aria-hidden="true">{domainHealthGlyph(health)}</span>
        <span data-domain-health-field="state" aria-label={`Health state: ${stateName}`}>
          {stateName}
        </span>
      </div>
      <dl className="contents">
        {fields.map(([key, label, value, accessibleName]) => (
          <div key={key} data-domain-health-field={key} aria-label={accessibleName}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
export function DomainHealthChip({ health }) {
  const state = domainHealthState(health);
  return (
    <span
      className="inline-flex items-center gap-1 text-xs font-medium text-ink"
      data-domain-health-chip={state}
      data-v2-status-word="domain-health"
      aria-label={`Domain health: ${domainHealthStateCopy[state]}`}
    >
      <span aria-hidden="true">{domainHealthGlyph(health)}</span>
      {domainHealthStateCopy[state]}
    </span>
  );
}
export function DomainList({ domains, busy, onVerify, error = "", onRetry = () => {} }) {
  return (
    <section
      data-v2-list="domains"
      className="grid min-w-0 gap-4 text-sm text-ink"
      aria-labelledby="monitored-heading"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
        <div>
          <h2 id="monitored-heading" className="text-base font-medium">
            Monitored domains
          </h2>
          <details>
            <summary>When to verify DNS</summary>
            <p className="mt-2 text-ink-muted">
              Automatic checks run daily. Verify is shown when records need attention, could not be
              checked, or are stale.
            </p>
          </details>
        </div>
      </div>
      {error ? (
        <section className="border-s-2 border-fail bg-surface p-4" role="alert">
          <h3 className="font-medium">Monitored domains could not load</h3>
          <p>{error}</p>
          <button className={`mt-3 ${actionClass}`} type="button" onClick={onRetry} disabled={busy}>
            Try again
          </button>
        </section>
      ) : domains === null ? (
        <p className="text-ink-muted" role="status">
          Loading monitored domains…
        </p>
      ) : domains.length === 0 ? (
        <section className="border-t border-border pt-4" aria-label="No monitored domains yet">
          <h3 className="font-medium">No monitored domains yet</h3>
          <p className="text-ink-muted">
            Add a domain to begin monitoring. Nothing is collected until its records are published.
          </p>
        </section>
      ) : (
        <div
          className="max-w-full overflow-x-auto"
          tabIndex={0}
          aria-label="Monitored domains table"
        >
          <table className="w-full min-w-[46rem] border-collapse">
            <caption className="sr-only">Monitored domains and their DNS health</caption>
            <thead>
              <tr className="border-b border-border text-left text-xs text-ink-muted">
                <th scope="col" className="py-2 pr-4">
                  Domain
                </th>
                <th scope="col" className="py-2 pr-4">
                  Routing
                </th>
                <th scope="col" className="py-2 pr-4">
                  Status
                </th>
                <th scope="col" className="py-2 pr-4">
                  Health
                </th>
                <th scope="col" className="py-2">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {domains.map((domain) => (
                <tr className="border-b border-border align-top hover:bg-hover" key={domain.domain}>
                  <th scope="row" className="py-3 pr-4 text-left font-medium">
                    <a
                      className={rowLinkClass}
                      href={`/domains/${encodeURIComponent(domain.domain)}`}
                    >
                      {domain.domain}
                    </a>
                  </th>
                  <td className="py-3 pr-4 text-ink-muted">
                    {domain.ingestMode === "central" ? "Central routing" : "Per-domain routing"}
                  </td>
                  <td className="py-3 pr-4">
                    <span data-v2-status-word="domain-active">
                      {domain.isActive ? "Active" : "Inactive"}
                    </span>
                  </td>
                  <td className="py-3 pr-4">
                    <DomainHealthChip health={domain.health} />
                    <details className="mt-2">
                      <summary>Health details</summary>
                      <div className="mt-2">
                        <DomainHealthIndicator health={domain.health} />
                      </div>
                    </details>
                  </td>
                  <td className="py-3">
                    <div className="flex flex-wrap gap-2">
                      <a
                        className={rowLinkClass}
                        href={`/domains/${encodeURIComponent(domain.domain)}`}
                      >
                        Records
                      </a>
                      <a
                        className={rowLinkClass}
                        href={`/reports?policyDomain=${encodeURIComponent(domain.domain)}`}
                      >
                        Reports
                      </a>
                      <a
                        className={rowLinkClass}
                        href={`/assessments?policyDomain=${encodeURIComponent(domain.domain)}`}
                      >
                        Assessments
                      </a>
                      {needsManualVerification(domain.health) ? (
                        <button
                          className={actionClass}
                          type="button"
                          aria-label={`Verify DNS for ${domain.domain}: ${domainHealthStateCopy[domainHealthState(domain.health)]}`}
                          onClick={() => onVerify(domain.domain)}
                          disabled={busy}
                        >
                          Verify
                        </button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
