import { StatusWord } from "@m7kni/ui";
import { useCallback } from "react";
import { defaultFetch } from "../shared/fetcher.ts";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { EmptySurface, Region, RouteLoadingState } from "./shell-primitives.jsx";
import { requestData, SurfaceError, useLoad } from "./surface-shared.jsx";

export const statusCopy = {
  healthy: "Healthy",
  "hard-failure": "Failure needs action",
  "transient-unreachable": "Could not reach yet",
};

export function dependenciesHref(domain) {
  return `/api/v1/dependencies?policyDomain=${encodeURIComponent(domain)}`;
}

export default function DomainDependenciesPage({ domain, request = defaultFetch }) {
  const state = useLoad(
    useCallback(
      (signal) =>
        requestData(dependenciesHref(domain), {
          request,
          signal,
          validate: (data) => isDependencyData(data, domain),
        }),
      [domain, request],
    ),
  );

  return (
    <section
      className="grid min-w-0 gap-6 text-ink"
      data-screen="domain-dependencies"
      data-v2-list="dependencies"
      aria-labelledby="domain-dependencies-heading"
    >
      <h1 className="text-lg font-semibold text-ink" id="domain-dependencies-heading">
        Dependencies for {domain}
      </h1>
      <p className="text-sm text-ink-soft">
        Checks show the last verified state. A temporary reachability problem is not presented as a
        broken dependency.
      </p>
      <DependencyLoadState
        result={{ state: state.status, dependencies: state.data?.dependencies ?? [] }}
        onRetry={state.retry}
      />
    </section>
  );
}

export function DependencyLoadState({ result, onRetry }) {
  if (result.state === "loading") {
    return <RouteLoadingState label="Checking dependency state" />;
  }
  if (result.state === "error") {
    return (
      <SurfaceError
        detail="The latest dependency evidence could not be loaded. No dependency is presented as healthy or failed until the read succeeds."
        onRetry={onRetry}
        title="Dependency state is unavailable"
      />
    );
  }
  if (result.dependencies.length === 0) {
    return (
      <EmptySurface title="No dependencies observed">
        No monitored SPF target, MTA-STS policy host, or external authorization record has been
        checked for this domain yet.
      </EmptySurface>
    );
  }
  return <DependencyList dependencies={result.dependencies} />;
}

export function DependencyList({ dependencies }) {
  return (
    <div className="grid min-w-0 gap-4" data-dependency-populated="true">
      {dependencies.map((item) => (
        <Region key={`${item.kind}:${item.dependency}`}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2>{item.dependency}</h2>
              <small>{item.kind}</small>
            </div>
            <StatusWord
              data-v2-status-word="dependencies"
              note={statusCopy[item.status] ?? "Unknown"}
              status={
                item.status === "healthy" ? "ok" : item.status === "hard-failure" ? "fail" : "warn"
              }
            />
          </div>
          <p>{item.detail}</p>
          <small>Last checked {formatCheckedAt(item.checkedAt)}</small>
        </Region>
      ))}
    </div>
  );
}

export function isDependencyData(data, domain) {
  return (
    data?.policyDomain === domain &&
    Array.isArray(data.dependencies) &&
    data.dependencies.every(isDependency)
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
