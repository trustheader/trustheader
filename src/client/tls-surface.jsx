import { useState } from "react";

import { TlsRptAnalyticsView } from "../features/tls/analytics-view";
import { Explanation } from "./design-system.jsx";
import { DomainSelection, parameter, SurfaceState, useSurface } from "./surface-shared.jsx";

export function TlsSurfacePage({ search = "" }) {
  const policyDomain = parameter(search, "policyDomain");
  const [rangeDays, setRangeDays] = useState(30);
  const path =
    policyDomain === null
      ? null
      : `/api/v1/tls?policyDomain=${encodeURIComponent(policyDomain)}&rangeDays=${rangeDays}`;
  const state = useSurface(path);
  const domains = useSurface("/api/v1/domains");
  if (policyDomain === null) {
    return <DomainSelection surface="TLS reporting" path="/tls" state={domains} />;
  }
  if (state.status !== "ready") return <SurfaceState state={state} />;
  return (
    <div
      aria-label="TLS delivery reporting meanings"
      data-feature="tls-surface"
      data-point-of-use-explanation="tls-delivery-reporting"
      data-screen="tls"
      role="region"
    >
      <Explanation id="tls-reporting-explanation" summary="What TLS delivery reporting means">
        <p>
          This evidence shows whether other mail systems could establish the encrypted delivery your
          domain advertises. A failure identifies a delivery path to investigate; it does not mean
          the message content was exposed or that every recipient was affected.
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
  );
}
