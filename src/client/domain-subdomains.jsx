import { Button, EmptyState, ErrorState, Panel, StatusPill } from "./design-system.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { SurfaceState, useSurface } from "./surface-shared.jsx";

const provenanceLabels = {
  report: "Report evidence",
  "certificate-transparency": "Certificate transparency observation",
};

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
  ) {
    return null;
  }
  return value;
}

export default function DomainSubdomainsPage({ domain }) {
  const state = useSurface(typeof domain === "string" ? domainSubdomainsPath(domain) : null);

  return (
    <section aria-label="Subdomains" data-screen="domain-subdomains">
      <p className="eyebrow">Observed domain estate</p>
      <h2>Subdomains for {domain}</h2>
      <p>
        Report evidence and stored certificate observations are combined without losing their
        provenance. Policy coverage is checked against DNS with the bounded tree walk.
      </p>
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
  if (data === null || data.policyDomain !== domain) {
    return (
      <ErrorState
        title="Subdomain inventory could not be read"
        action={
          typeof onRetry === "function" ? (
            <Button aria-label="Retry loading subdomain inventory" onClick={onRetry}>
              Try again
            </Button>
          ) : null
        }
      >
        <p>The subdomain evidence response was invalid.</p>
      </ErrorState>
    );
  }
  return (
    <>
      <Panel aria-label="Certificate transparency evidence boundary">
        <h3>Certificate transparency scope</h3>
        <p>
          Persisted certificate observations are not a complete CT census. A name is labelled as a
          certificate observation only after the read-only CT client returned and stored it.
        </p>
      </Panel>
      {data.inventoryTruncated ? (
        <p role="status">
          This response is bounded to the first 32 observed names. Narrower paging is not yet
          available.
        </p>
      ) : null}
      {data.inventory.length === 0 ? (
        <EmptyState title="No subdomains observed">
          <p>No report or persisted certificate evidence currently identifies a subdomain.</p>
        </EmptyState>
      ) : (
        <Panel aria-label={`Subdomain policy coverage for ${domain}`}>
          <table>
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
                      <Button
                        as="a"
                        intent="secondary"
                        href={`/domains/${encodeURIComponent(domain)}/lockdown?subdomain=${encodeURIComponent(entry.subdomain)}`}
                      >
                        Review non-sending lockdown
                      </Button>
                    ) : (
                      "No action from this inventory"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}
    </>
  );
}

function coverageState(coverage) {
  if (coverage.status === "own-record") {
    return (
      <span data-policy-coverage="verified">
        <StatusPill tone="success">Own record verified at {coverage.policyDomain}</StatusPill>
      </span>
    );
  }
  if (coverage.status === "ancestor-policy") {
    return (
      <span data-policy-coverage="verified">
        <StatusPill tone="success">Inherited policy verified at {coverage.policyDomain}</StatusPill>
      </span>
    );
  }
  if (coverage.status === "uncovered") {
    return (
      <span data-policy-coverage="uncovered">
        <StatusPill tone="warn">No effective policy found by the bounded DNS tree walk</StatusPill>
      </span>
    );
  }
  return (
    <span data-policy-coverage="unverified">
      <StatusPill tone="neutral">DNS tree walk was inconclusive</StatusPill>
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
  ) {
    return false;
  }
  if (["own-record", "ancestor-policy"].includes(value.coverage.status)) {
    return typeof value.coverage.policyDomain === "string" && value.coverage.policyDomain !== "";
  }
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
