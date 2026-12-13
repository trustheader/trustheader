import { Button } from "@m7kni/ui";
import { CircleNotchIcon } from "@phosphor-icons/react";
import { useEffect } from "react";
import { calloutClass } from "./shell-primitives.jsx";
import { navigate } from "./routes.js";
import { isDomainList, policyDomainHref, SurfaceError } from "./surface-shared.jsx";
export function DomainScopeSelector({
  surface,
  path,
  policyDomain = null,
  state,
  onDomainScope = undefined,
}) {
  const validDomains = state.status === "ready" && isDomainList(state.data?.domains);
  const selectedDomain = validDomains ? ownedPolicyDomain(policyDomain, state) : null;
  useEffect(() => {
    if (selectedDomain !== null) onDomainScope?.(selectedDomain);
    else if (validDomains && policyDomain !== null) onDomainScope?.(null);
  }, [onDomainScope, policyDomain, selectedDomain, validDomains]);

  if (state.status === "error") {
    return <SurfaceError detail={state.detail} onRetry={state.retry} />;
  }
  if (state.status !== "ready") {
    return (
      <p className="flex items-center gap-2 font-mono text-xs text-ink-muted" role="status">
        <CircleNotchIcon aria-hidden="true" className="size-3.5 animate-spin" />
        Loading monitored domains…
      </p>
    );
  }
  if (!isDomainList(state.data?.domains)) {
    return (
      <SurfaceError detail="The monitored domains response was invalid." onRetry={state.retry} />
    );
  }
  if (state.data.domains.length === 0) {
    return (
      <section className={calloutClass()} role="status">
        <h2 className="text-sm font-semibold text-ink">No monitored domains yet</h2>
        <p className="mt-1 text-sm text-ink-soft">
          Add a monitored domain before viewing {surface.toLowerCase()}.
        </p>
        <div className="mt-3">
          <Button nativeButton={false} render={<a href="/domains/new" />} size="sm">
            Add a domain
          </Button>
        </div>
      </section>
    );
  }
  return (
    <section
      aria-label={`${surface} domain scope`}
      className="domain-scope-selector flex min-w-0 flex-wrap items-end gap-3 border-y border-border bg-surface px-4 py-2 sm:px-6"
      data-domain-scope="compact"
    >
      <form
        action={path}
        onSubmit={(event) => {
          event.preventDefault();
          const selected = new FormData(event.currentTarget).get("policyDomain");
          if (state.data.domains.some(({ domain }) => domain === selected))
            navigate(policyDomainHref(path, selected));
        }}
        className="flex min-w-0 max-w-full flex-wrap items-end gap-2"
        method="get"
      >
        <label
          className="grid gap-1 font-mono text-2xs font-medium tracking-label text-ink-muted uppercase"
          htmlFor={`${path.slice(1)}-policy-domain`}
        >
          Domain scope
        </label>
        <select
          name="policyDomain"
          className="h-7 min-h-0 min-w-0 max-w-full rounded-md border border-border bg-canvas px-2 py-0 font-mono text-xs text-ink focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring sm:min-w-56"
          defaultValue={selectedDomain ?? ""}
          id={`${path.slice(1)}-policy-domain`}
          required
        >
          <option disabled value="">
            Select a monitored domain
          </option>
          {state.data.domains.map(({ domain }) => (
            <option key={domain} value={domain}>
              {domain}
            </option>
          ))}
        </select>
        <Button size="sm" type="submit">
          Apply scope
        </Button>
      </form>
      <p className="min-w-0 text-xs text-ink-muted sm:ml-auto">
        {selectedDomain === null
          ? `Choose a domain to view ${surface} evidence.`
          : `Viewing ${selectedDomain}. This scope carries across Reports, Assessments and TLS delivery.`}
      </p>
    </section>
  );
}

export function ownedPolicyDomain(policyDomain, domainState) {
  if (
    policyDomain === null ||
    domainState.status !== "ready" ||
    !isDomainList(domainState.data?.domains)
  ) {
    return null;
  }
  return domainState.data.domains.some(({ domain }) => domain === policyDomain)
    ? policyDomain
    : null;
}
