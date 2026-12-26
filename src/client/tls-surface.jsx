import { TlsRptAnalyticsView } from "../features/tls/analytics-view";
import { DomainScopeSelector, ownedPolicyDomain } from "./domain-scope.jsx";
import { replaceViewParameter } from "./routes.js";
import {
  isDomainList,
  parameter,
  reportingRangeDays,
  SurfaceError,
  SurfaceState,
  useSurface,
} from "./surface-shared.jsx";

export function TlsSurfacePage({
  search = "",
  onDomainScope = undefined,
  domains = /** @type {ReturnType<typeof useSurface>} */ ({ status: "loading" }),
}) {
  const policyDomain = parameter(search, "policyDomain");
  const rangeDays = reportingRangeDays(search);
  const scopedPolicyDomain = ownedPolicyDomain(policyDomain, domains);
  const path =
    scopedPolicyDomain === null
      ? null
      : `/api/v1/tls?policyDomain=${encodeURIComponent(scopedPolicyDomain)}&rangeDays=${rangeDays}`;
  const state = useSurface(path);
  if (domains.status !== "ready" || !isDomainList(domains.data?.domains)) {
    return (
      <div className="grid min-w-0 gap-6" data-screen="tls">
        <header className="grid gap-1">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Monitoring
          </p>
          <h1 className="text-lg font-semibold text-ink">TLS reporting</h1>
        </header>
        <DomainScopeSelector
          onDomainScope={onDomainScope}
          surface="TLS reporting"
          path="/tls"
          policyDomain={policyDomain}
          state={domains}
        />
      </div>
    );
  }
  if (scopedPolicyDomain === null) {
    return (
      <div className="grid min-w-0 gap-6" data-screen="tls">
        <header className="grid gap-1">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Monitoring
          </p>
          <h1 className="text-lg font-semibold text-ink">TLS reporting</h1>
        </header>
        <DomainScopeSelector
          onDomainScope={onDomainScope}
          surface="TLS reporting"
          path="/tls"
          policyDomain={policyDomain}
          state={domains}
        />
        {policyDomain === null ? null : (
          <SurfaceError detail="The selected policy domain is not available to this authenticated tenant." />
        )}
      </div>
    );
  }
  if (state.status !== "ready") {
    return (
      <div className="grid min-w-0 gap-6" data-screen="tls">
        <header className="grid gap-1">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Monitoring
          </p>
          <h1 className="text-lg font-semibold text-ink">TLS reporting</h1>
        </header>
        <DomainScopeSelector
          onDomainScope={onDomainScope}
          surface="TLS reporting"
          path="/tls"
          policyDomain={scopedPolicyDomain}
          state={domains}
        />
        <SurfaceState state={state} />
      </div>
    );
  }
  return (
    <>
      <DomainScopeSelector
        onDomainScope={onDomainScope}
        surface="TLS reporting"
        path="/tls"
        policyDomain={scopedPolicyDomain}
        state={domains}
      />
      <div
        aria-label="TLS delivery reporting meanings"
        className="grid min-w-0 gap-6"
        data-feature="tls-surface"
        data-point-of-use-explanation="tls-delivery-reporting"
        data-screen="tls"
        role="region"
      >
        <div className="grid min-w-0 items-start gap-4 md:grid-cols-[minmax(0,1fr)_auto]">
          <details
            className="min-w-0 border-y border-border bg-surface px-6 py-3 text-sm text-ink-soft"
            id="tls-reporting-explanation"
          >
            <summary className="cursor-pointer font-medium text-ink">
              What TLS delivery reporting means
            </summary>
            <div className="grid gap-3 pt-3">
              <p>
                This evidence shows whether other mail systems could establish the encrypted
                delivery your domain advertises. A failure identifies a delivery path to
                investigate; it does not mean the message content was exposed or that every
                recipient was affected.
              </p>
            </div>
          </details>
          <label className="grid w-fit gap-1 text-xs text-ink-muted">
            Reporting range
            <select
              className="h-7 min-h-0 min-w-32 rounded-md border border-border bg-canvas px-2 py-0 font-mono text-xs text-ink focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring"
              value={rangeDays}
              onChange={(event) =>
                replaceViewParameter("/tls", search, "rangeDays", event.target.value)
              }
            >
              <option value="7">7 days</option>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
            </select>
          </label>
        </div>
        <TlsRptAnalyticsView
          analytics={state.data.analytics}
          tlsReporting={state.data.tlsReporting}
        />
      </div>
    </>
  );
}
