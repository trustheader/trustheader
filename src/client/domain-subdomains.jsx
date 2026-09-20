import { StatusWord } from "@m7kni/ui";
import { InfoIcon, WarningIcon } from "@phosphor-icons/react";

import { formatOperatorTimestamp } from "./presentation.jsx";
import { calloutClass } from "./shell-primitives.jsx";
import { SurfaceState, useSurface } from "./surface-shared.jsx";

const provenanceLabels = {
  report: "Report evidence",
  "certificate-transparency": "Certificate transparency observation",
};
const actionClass =
  "inline-flex min-h-10 items-center rounded-sm border border-border bg-raised px-3 py-2 text-sm font-medium text-ink hover:bg-surface focus-visible:outline-1 focus-visible:outline-ring focus-visible:ring-3 focus-visible:ring-ring/50";
export function domainSubdomainsPath(domain) {
  return `/api/v1/subdomains?policyDomain=${encodeURIComponent(domain)}`;
}
export function subdomainInventoryState(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof value.policyDomain !== "string" ||
    value.certificateTransparencyCoverage !== "persisted-observations-only" ||
    typeof value.inventoryTruncated !== "boolean" ||
    !Array.isArray(value.inventory) ||
    !value.inventory.every(isInventoryEntry)
  )
    return null;
  return value;
}

export default function DomainSubdomainsPage({ domain }) {
  const state = useSurface(typeof domain === "string" ? domainSubdomainsPath(domain) : null);
  return (
    <section
      aria-labelledby="domain-subdomains-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="domain-subdomains"
      data-v2-list="subdomains"
    >
      <header className="border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Observed domain estate
        </p>
        <h1 className="mt-1 text-lg font-semibold" id="domain-subdomains-heading">
          Subdomains for {domain}
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Report evidence and stored certificate observations are combined without losing their
          provenance. Policy coverage is checked against DNS with the bounded tree walk.
        </p>
      </header>
      {state.status !== "ready" ? (
        <SurfaceState state={state} onRetry={state.retry} />
      ) : (
        <SubdomainInventory
          data={subdomainInventoryState(state.data)}
          domain={domain}
          onRetry={state.retry}
        />
      )}
    </section>
  );
}

export function SubdomainInventory({ data, domain, onRetry = undefined }) {
  if (data === null || data.policyDomain !== domain)
    return (
      <section className={calloutClass({ tone: "warn" })} role="alert">
        <h2 className="text-base font-semibold">Subdomain inventory could not be read</h2>
        <p className="mt-1 text-sm text-ink-soft">The subdomain evidence response was invalid.</p>
        {typeof onRetry === "function" ? (
          <button
            className={actionClass + " mt-3"}
            aria-label="Retry loading subdomain inventory"
            onClick={onRetry}
            type="button"
          >
            Try again
          </button>
        ) : null}
      </section>
    );
  return (
    <div className="grid min-w-0 gap-6">
      <section
        className="border-y border-border bg-surface px-6 py-4"
        aria-label="Certificate transparency evidence boundary"
      >
        <div className="flex items-start gap-2">
          <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ink-muted" />
          <div>
            <h2 className="text-base font-semibold">Certificate transparency scope</h2>
            <p className="mt-1 text-sm text-ink-soft">
              Persisted certificate observations are not a complete CT census. A name is labelled as
              a certificate observation only after the read-only CT client returned and stored it.
            </p>
          </div>
        </div>
      </section>
      {data.inventoryTruncated ? (
        <p
          className={calloutClass({ tone: "warn", className: "flex gap-2 text-sm text-ink-soft" })}
          role="status"
        >
          <WarningIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warn" />
          This response is bounded to the first 32 observed names. Narrower paging is not yet
          available.
        </p>
      ) : null}
      {data.inventory.length === 0 ? (
        <section className={calloutClass()} role="status">
          <h2 className="text-sm font-semibold">No subdomains observed</h2>
          <p className="mt-1 text-sm text-ink-soft">
            No report or persisted certificate evidence currently identifies a subdomain.
          </p>
        </section>
      ) : (
        <TableRegion label={`Scrollable subdomain policy coverage for ${domain} table`}>
          <table>
            <caption>Subdomain policy coverage</caption>
            <thead>
              <tr>
                <th scope="col">Subdomain</th>
                <th scope="col">Observed through</th>
                <th scope="col">First observed</th>
                <th scope="col">Last observed</th>
                <th scope="col">Policy coverage</th>
                <th scope="col">Next step</th>
              </tr>
            </thead>
            <tbody>
              {data.inventory.map((entry) => (
                <tr key={entry.subdomain}>
                  <th scope="row">{entry.subdomain}</th>
                  <td>{entry.provenance.map((source) => provenanceLabels[source]).join("; ")}</td>
                  <td>{formatTimestamp(entry.firstObservedAt)}</td>
                  <td>{formatTimestamp(entry.lastObservedAt)}</td>
                  <td>{coverageState(entry.coverage)}</td>
                  <td>
                    {entry.coverage.status === "uncovered" ? (
                      <a
                        className={actionClass}
                        href={`/domains/${encodeURIComponent(domain)}/lockdown?subdomain=${encodeURIComponent(entry.subdomain)}`}
                      >
                        Review non-sending lockdown
                      </a>
                    ) : (
                      "No action from this inventory"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableRegion>
      )}
    </div>
  );
}

function TableRegion({ label, children }) {
  return (
    <div
      aria-label={label}
      className="w-full max-w-full overflow-x-auto border-y border-border bg-surface focus-visible:outline-1 focus-visible:outline-ring focus-visible:ring-3 focus-visible:ring-ring/50 [&_table]:min-w-[58rem] [&_table]:w-full [&_table]:border-collapse [&_table]:text-ink-soft [&_caption]:sr-only [&_th]:h-8 [&_th]:px-3 [&_th]:text-left [&_th]:text-xs [&_th]:font-medium [&_thead_th]:text-ink-muted [&_tbody_th]:text-ink [&_td]:h-10 [&_td]:px-3 [&_td]:text-sm [&_tbody_tr]:border-t [&_tbody_tr]:border-border"
      role="region"
      tabIndex={0}
    >
      {children}
    </div>
  );
}
function coverageState(coverage) {
  if (coverage.status === "own-record")
    return (
      <StatusWord
        data-policy-coverage="verified"
        note={`Own record verified at ${coverage.policyDomain}`}
        status="ok"
      />
    );
  if (coverage.status === "ancestor-policy")
    return (
      <StatusWord
        data-policy-coverage="verified"
        note={`Inherited policy verified at ${coverage.policyDomain}`}
        status="ok"
      />
    );
  if (coverage.status === "uncovered")
    return (
      <StatusWord
        data-policy-coverage="uncovered"
        note="No effective policy found by the bounded DNS tree walk"
        status="warn"
      />
    );
  return (
    <span data-policy-coverage="unverified" className="text-sm text-ink-soft">
      DNS tree walk was inconclusive
    </span>
  );
}
function isInventoryEntry(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    typeof value.subdomain !== "string" ||
    !Array.isArray(value.provenance) ||
    value.provenance.length === 0 ||
    new Set(value.provenance).size !== value.provenance.length ||
    !value.provenance.every((source) => source in provenanceLabels) ||
    !validTimestamp(value.firstObservedAt) ||
    !validTimestamp(value.lastObservedAt) ||
    value.firstObservedAt > value.lastObservedAt ||
    value.coverage === null ||
    typeof value.coverage !== "object"
  )
    return false;
  if (["own-record", "ancestor-policy"].includes(value.coverage.status))
    return typeof value.coverage.policyDomain === "string" && value.coverage.policyDomain !== "";
  return (
    ["uncovered", "unverified"].includes(value.coverage.status) &&
    value.coverage.policyDomain === null
  );
}
function validTimestamp(value) {
  return typeof value === "string" && !Number.isNaN(new Date(value).valueOf());
}
function formatTimestamp(value) {
  return formatOperatorTimestamp(value);
}
