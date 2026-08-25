import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { EmptyState, Panel } from "./design-system.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";

export const statusCopy = {
  healthy: "Healthy",
  "hard-failure": "Failure needs action",
  "transient-unreachable": "Could not reach yet",
};

export function dependenciesHref(domain) {
  return `/api/v1/dependencies?policyDomain=${encodeURIComponent(domain)}`;
}

export default function DomainDependenciesPage({ domain, request = defaultFetch }) {
  const [result, setResult] = useState({ state: "loading", dependencies: [] });

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    void request(dependenciesHref(domain), {
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("Dependency state was not returned.");
        const body = await response.json();
        if (!isDependencyResponse(body, domain)) throw new Error("Dependency state was invalid.");
        if (!cancelled) setResult({ state: "ready", dependencies: body.data.dependencies });
      })
      .catch(() => {
        if (!cancelled) setResult({ state: "error", dependencies: [] });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [domain, request]);

  return (
    <section data-screen="domain-dependencies" aria-labelledby="domain-dependencies-heading">
      <h1 id="domain-dependencies-heading">Dependencies for {domain}</h1>
      <p>
        Checks show the last verified state. A temporary reachability problem is not presented as a
        broken dependency.
      </p>
      {result.state === "loading" ? <p>Checking dependency state…</p> : null}
      {result.state === "error" ? (
        <EmptyState
          title="Dependency state is unavailable"
          detail="Try again after the next scheduled check."
        />
      ) : null}
      {result.state === "ready" && result.dependencies.length === 0 ? (
        <EmptyState
          title="No dependencies observed"
          detail="No monitored SPF target, MTA-STS policy host, or external authorization record has been checked for this domain yet."
        />
      ) : null}
      {result.state === "ready" && result.dependencies.length > 0 ? (
        <DependencyList dependencies={result.dependencies} />
      ) : null}
    </section>
  );
}

export function DependencyList({ dependencies }) {
  return (
    <div className="panel-stack" data-dependency-populated="true">
      {dependencies.map((item) => (
        <Panel key={`${item.kind}:${item.dependency}`}>
          <div className="panel-heading-row">
            <div>
              <h2>{item.dependency}</h2>
              <small>{item.kind}</small>
            </div>
            <span>{statusCopy[item.status] ?? "Unknown"}</span>
          </div>
          <p>{item.detail}</p>
          <small>Last checked {formatCheckedAt(item.checkedAt)}</small>
        </Panel>
      ))}
    </div>
  );
}

export function isDependencyResponse(value, domain) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.status === "ok" &&
    value.data?.policyDomain === domain &&
    Array.isArray(value.data.dependencies) &&
    value.data.dependencies.every(isDependency)
  );
}

function isDependency(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.dependency === "string" &&
    ["spf-include", "spf-redirect", "mta-sts-policy", "dmarc-authorization"].includes(value.kind) &&
    ["healthy", "hard-failure", "transient-unreachable"].includes(value.status) &&
    typeof value.detail === "string" &&
    typeof value.checkedAt === "string"
  );
}

function formatCheckedAt(value) {
  return formatOperatorTimestamp(value);
}
