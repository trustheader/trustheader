import { useState } from "react";

import { TlsRptAnalyticsView } from "../features/tls/analytics-view";
import { DomainScopeSelector, ownedPolicyDomain } from "./assessment-surface.jsx";
import { Explanation } from "./design-system.jsx";
import {
  isDomainList,
  parameter,
  SurfaceError,
  SurfaceState,
  useSurface,
} from "./surface-shared.jsx";

export function TlsSurfacePage({ search = "", onDomainScope = undefined }) {
  const policyDomain = parameter(search, "policyDomain");
  const [rangeDays, setRangeDays] = useState(30);
  const domains = useSurface("/api/v1/domains");
  const scopedPolicyDomain = ownedPolicyDomain(policyDomain, domains);
  const path =
    scopedPolicyDomain === null
      ? null
      : `/api/v1/tls?policyDomain=${encodeURIComponent(scopedPolicyDomain)}&rangeDays=${rangeDays}`;
  const state = useSurface(path);
  if (domains.status !== "ready" || !isDomainList(domains.data?.domains)) {
    return (
      <DomainScopeSelector
        onDomainScope={onDomainScope}
        surface="TLS reporting"
        path="/tls"
        policyDomain={policyDomain}
        state={domains}
      />
    );
  }
  if (scopedPolicyDomain === null) {
    return (
      <>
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
      </>
    );
  }
  if (state.status !== "ready") {
    return (
      <>
        <DomainScopeSelector
          onDomainScope={onDomainScope}
          surface="TLS reporting"
          path="/tls"
          policyDomain={scopedPolicyDomain}
          state={domains}
        />
        <SurfaceState state={state} />
      </>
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
        data-feature="tls-surface"
        data-point-of-use-explanation="tls-delivery-reporting"
        data-screen="tls"
        role="region"
      >
        <Explanation id="tls-reporting-explanation" summary="What TLS delivery reporting means">
          <p>
            This evidence shows whether other mail systems could establish the encrypted delivery
            your domain advertises. A failure identifies a delivery path to investigate; it does not
            mean the message content was exposed or that every recipient was affected.
          </p>
        </Explanation>
        <label className="tls-range-control">
          Reporting range{" "}
          <select value={rangeDays} onChange={(event) => setRangeDays(Number(event.target.value))}>
            <option value="7">7 days</option>
            <option value="30">30 days</option>
            <option value="90">90 days</option>
          </select>
        </label>
        <TlsRptAnalyticsView analytics={state.data.analytics} />
      </div>
    </>
  );
}
