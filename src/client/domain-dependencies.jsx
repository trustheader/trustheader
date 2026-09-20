import { Skeleton, StatusWord } from "@m7kni/ui";
import { CircleNotchIcon, InfoIcon, WarningIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { defaultFetch } from "../shared/fetcher.ts";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { calloutClass } from "./shell-primitives.jsx";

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
        result={result}
        onRetry={() => setReloadToken((current) => current + 1)}
      />
    </section>
  );
}

export function DependencyLoadState({ result, onRetry }) {
  if (result.state === "loading") {
    return <V2LoadingState label="Checking dependency state" />;
  }
  if (result.state === "error") {
    return (
      <V2ErrorState
        title="Dependency state is unavailable"
        action={<V2Button onClick={onRetry}>Try again</V2Button>}
      >
        The latest dependency evidence could not be loaded. No dependency is presented as healthy or
        failed until the read succeeds.
      </V2ErrorState>
    );
  }
  if (result.dependencies.length === 0) {
    return (
      <V2EmptyState title="No dependencies observed">
        No monitored SPF target, MTA-STS policy host, or external authorization record has been
        checked for this domain yet.
      </V2EmptyState>
    );
  }
  return <DependencyList dependencies={result.dependencies} />;
}

export function DependencyList({ dependencies }) {
  return (
    <div className="grid min-w-0 gap-4" data-dependency-populated="true">
      {dependencies.map((item) => (
        <V2Region key={`${item.kind}:${item.dependency}`}>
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
        </V2Region>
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

function V2Region({ children, ...props }) {
  return (
    <section className="border-y border-border bg-surface px-6 py-4" {...props}>
      {children}
    </section>
  );
}
function V2Button({ children, ...props }) {
  return (
    <button
      className="mt-3 inline-flex h-7 min-h-0 items-center rounded-sm bg-primary px-3 text-sm font-medium text-primary-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
      type="button"
      {...props}
    >
      {children}
    </button>
  );
}
function V2LoadingState({ label }) {
  return (
    <section className="grid gap-3 border-y border-border bg-surface px-6 py-4" role="status">
      <Skeleton aria-label={label} className="h-24 w-full" role="status" />
      <span className="flex items-center gap-2 text-sm text-ink-soft">
        <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin" />
        {label}
      </span>
    </section>
  );
}
function V2ErrorState({ title, children, action = null }) {
  return (
    <section className={calloutClass({ tone: "fail", className: "flex gap-3" })} role="alert">
      <WarningIcon aria-hidden="true" className="mt-0.5 size-4 text-fail" />
      <div>
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
        <div className="mt-1 text-sm text-ink-soft">{children}</div>
        {action}
      </div>
    </section>
  );
}
function V2EmptyState({ title, children }) {
  return (
    <section className={calloutClass({ className: "flex gap-3" })} role="status">
      <InfoIcon aria-hidden="true" className="mt-0.5 size-4 text-ink-muted" />
      <div>
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
        <div className="mt-1 text-sm text-ink-soft">{children}</div>
      </div>
    </section>
  );
}
