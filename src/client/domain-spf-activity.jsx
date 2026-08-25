import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";

const evidenceCopy = {
  observed: "Observed traffic",
  "none-observed": "None observed in this window",
  unavailable: "Attribution unavailable",
  "not-authorizing": "Does not authorize traffic",
};

export function spfActivityHref(domain, rangeDays) {
  return `/api/v1/spf-activity?policyDomain=${encodeURIComponent(domain)}&rangeDays=${String(rangeDays)}`;
}

export function SpfActivityResults({ activity }) {
  return (
    <>
      <section aria-labelledby="spf-activity-evidence-heading">
        <h2 id="spf-activity-evidence-heading">Mechanism activity</h2>
        {activity.terms.length === 0 ? (
          <p>No attributable SPF mechanisms are available for the current record.</p>
        ) : (
          <ul aria-label={`SPF mechanism activity for ${activity.policyDomain}`}>
            {activity.terms.map((term) => (
              <li key={term.id} style={{ marginInlineStart: `${String(term.depth)}rem` }}>
                <p>
                  <code>{term.term}</code> — <strong>{evidenceCopy[term.evidence]}</strong>
                </p>
                {term.depth > 0 ? (
                  <p className="muted">
                    Nested in <code>{term.domain}</code>
                  </p>
                ) : null}
                {term.evidence === "observed" ? (
                  <p>
                    {term.messageCount} observed message{term.messageCount === 1 ? "" : "s"} from{" "}
                    {term.entities.map(({ name }) => name).join(", ")}.
                  </p>
                ) : null}
                {term.evidence === "none-observed" ? (
                  <p>This is an absence-of-evidence result, not removal certainty.</p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
      <aside className="notice notice-info" aria-labelledby="spf-activity-caveats-heading">
        <h2 id="spf-activity-caveats-heading">Before changing SPF</h2>
        <ul>
          {activity.caveats.map((caveat) => (
            <li key={caveat}>{caveat}</li>
          ))}
        </ul>
      </aside>
      <section aria-labelledby="spf-prune-preview-heading">
        <h2 id="spf-prune-preview-heading">Reduced-record preview</h2>
        <p>
          <strong>Preview only — nothing is published.</strong> Review every removed term with the
          sender owner before making a DNS change.
        </p>
        {activity.prunePreview.record === null ? (
          <p>A preview is unavailable until one valid SPF record can be read.</p>
        ) : (
          <pre aria-label="SPF prune preview">{activity.prunePreview.record}</pre>
        )}
        {activity.prunePreview.removedTerms.length === 0 ? (
          <p>No terms qualify for a none-observed preview in this window.</p>
        ) : (
          <p>Preview omits: {activity.prunePreview.removedTerms.join(", ")}.</p>
        )}
      </section>
    </>
  );
}

export default function DomainSpfActivityPage({ domain, request = defaultFetch }) {
  const [rangeDays, setRangeDays] = useState(30);
  const [state, setState] = useState({ status: "loading", activity: null });

  useEffect(() => {
    const normalized = domain?.trim().toLowerCase() ?? "";
    if (normalized === "") {
      setState({ status: "error", activity: null, message: "The monitored domain is invalid." });
      return undefined;
    }
    const controller = new AbortController();
    let cancelled = false;
    setState({ status: "loading", activity: null });
    void request(spfActivityHref(normalized, rangeDays), {
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (!response.ok || !isSpfActivityResponse(body)) {
          throw new Error(body?.error?.message ?? "SPF activity could not be loaded.");
        }
        if (!cancelled) setState({ status: "ready", activity: body.data });
      })
      .catch((error) => {
        if (cancelled || error?.name === "AbortError") return;
        setState({
          status: "error",
          activity: null,
          message: error instanceof Error ? error.message : "SPF activity could not be loaded.",
        });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [domain, rangeDays, request]);

  return (
    <section data-screen="domain-spf-activity" aria-labelledby="domain-spf-activity-heading">
      <h1 id="domain-spf-activity-heading">SPF activity for {domain}</h1>
      <p>
        Compare current SPF authorization with sending sources observed in retained aggregate
        reports.
      </p>
      <label htmlFor="spf-activity-window">Observation window</label>{" "}
      <select
        id="spf-activity-window"
        value={rangeDays}
        onChange={(event) => setRangeDays(Number(event.target.value))}
      >
        <option value={7}>7 days</option>
        <option value={30}>30 days</option>
        <option value={90}>90 days</option>
      </select>
      {state.status === "loading" ? <p aria-live="polite">Loading SPF activity…</p> : null}
      {state.status === "error" ? <p role="alert">{state.message}</p> : null}
      {state.status === "ready" ? <SpfActivityResults activity={state.activity} /> : null}
    </section>
  );
}

function isSpfActivityResponse(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.status === "ok" &&
    value.data !== null &&
    typeof value.data === "object" &&
    Array.isArray(value.data.terms) &&
    Array.isArray(value.data.caveats) &&
    value.data.prunePreview?.publishes === false
  );
}
