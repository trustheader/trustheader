import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, EmptyState, ErrorState, LoadingState, Panel } from "./design-system.jsx";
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
  const [reloadToken, setReloadToken] = useState(0);
  const [result, setResult] = useState({ state: "loading", dependencies: [] });

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setResult({ state: "loading", dependencies: [] });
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
  }, [domain, request, reloadToken]);

  return (
    <section data-screen="domain-dependencies" aria-labelledby="domain-dependencies-heading">
      <h1 id="domain-dependencies-heading">Dependencies for {domain}</h1>
      <p>
        Checks show the last verified state. A temporary reachability problem is not presented as a
        broken dependency.
      </p>
      <DependencyLoadState
        result={result}
        onRetry={() => setReloadToken((current) => current + 1)}
      />
    </section>
  );
}

export function DependencyLoadState({ result, onRetry }) {
  if (result.state === "loading") {
    return <LoadingState label="Checking dependency state" />;
  }
  if (result.state === "error") {
    return (
      <ErrorState
        title="Dependency state is unavailable"
        action={<Button onClick={onRetry}>Try again</Button>}
      >
        The latest dependency evidence could not be loaded. No dependency is presented as healthy or
        failed until the read succeeds.
      </ErrorState>
    );
  }
  if (result.dependencies.length === 0) {
    return (
      <EmptyState title="No dependencies observed">
        No monitored SPF target, MTA-STS policy host, or external authorization record has been
        checked for this domain yet.
      </EmptyState>
    );
  }
  return <DependencyList dependencies={result.dependencies} />;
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
