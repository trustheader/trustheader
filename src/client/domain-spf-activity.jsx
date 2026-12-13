import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { calloutClass } from "./shell-primitives.jsx";
import { SurfaceError } from "./surface-shared.jsx";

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
    <div className="grid min-w-0 gap-6">
      <section className="grid gap-3" aria-labelledby="spf-activity-evidence-heading">
        <h2 className="text-sm font-semibold" id="spf-activity-evidence-heading">
          Mechanism activity
        </h2>
        {activity.terms.length === 0 ? (
          <div className={calloutClass()} role="status">
            <p className="text-sm font-semibold">
              No attributable SPF mechanisms are available for the current record.
            </p>
          </div>
        ) : (
          <div
            className="min-w-0 overflow-x-auto focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            role="region"
            tabIndex={0}
            aria-label="Scrollable SPF mechanism activity table"
          >
            <table className="w-full min-w-[44rem] border-collapse text-sm">
              <caption className="sr-only">SPF mechanism activity</caption>
              <thead>
                <tr className="border-y border-border text-left">
                  <th className="px-3 py-2 font-medium" scope="col">
                    Mechanism
                  </th>
                  <th className="px-3 py-2 font-medium" scope="col">
                    Evidence
                  </th>
                  <th className="px-3 py-2 text-right font-medium" scope="col">
                    Observed messages
                  </th>
                  <th className="px-3 py-2 font-medium" scope="col">
                    Context
                  </th>
                </tr>
              </thead>
              <tbody>
                {activity.terms.map((term) => (
                  <tr className="border-b border-border align-top" key={term.id}>
                    <th className="px-3 py-3 text-left font-normal" scope="row">
                      <code>{term.term}</code>
                    </th>
                    <td className="px-3 py-3">
                      <strong>{evidenceCopy[term.evidence]}</strong>
                      {term.evidence === "none-observed" ? (
                        <span className="mt-1 block text-xs text-ink-muted">
                          Absence of evidence, not removal certainty.
                        </span>
                      ) : null}
                    </td>
                    <td className="px-3 py-3 text-right font-mono tabular-nums">
                      {term.messageCount}
                    </td>
                    <td className="px-3 py-3 text-ink-soft">
                      {term.depth > 0 ? (
                        <span>
                          Depth {term.depth}; nested in <code>{term.domain}</code>
                        </span>
                      ) : (
                        <span>Root record</span>
                      )}
                      {term.evidence === "observed" ? (
                        <span className="mt-1 block">
                          Observed from {term.entities.map(({ name }) => name).join(", ")}.
                        </span>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <aside className={calloutClass()} aria-labelledby="spf-activity-caveats-heading">
        <h2 className="text-sm font-semibold" id="spf-activity-caveats-heading">
          Before changing SPF
        </h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink-soft">
          {activity.caveats.map((caveat) => (
            <li key={caveat}>{caveat}</li>
          ))}
        </ul>
      </aside>
      <section
        className="grid gap-3 border-t border-border pt-5"
        aria-labelledby="spf-prune-preview-heading"
      >
        <h2 className="text-sm font-semibold" id="spf-prune-preview-heading">
          Reduced-record preview
        </h2>
        <p className="text-sm text-ink-soft">
          <strong className="text-ink">Preview only: nothing is published.</strong> Review every
          removed term with the sender owner before making a DNS change.
        </p>
        {activity.prunePreview.record === null ? (
          <p>A preview is unavailable until one valid SPF record can be read.</p>
        ) : (
          <pre
            className="min-w-0 overflow-x-auto border-y border-border bg-surface px-4 py-3 text-xs"
            aria-label="SPF prune preview"
          >
            {activity.prunePreview.record}
          </pre>
        )}
        {activity.prunePreview.removedTerms.length === 0 ? (
          <p>No terms qualify for a none-observed preview in this window.</p>
        ) : (
          <p>Preview omits: {activity.prunePreview.removedTerms.join(", ")}.</p>
        )}
      </section>
    </div>
  );
}

export default function DomainSpfActivityPage({ domain, request = defaultFetch }) {
  const [rangeDays, setRangeDays] = useState(30);
  const [state, setState] = useState(
    /** @type {{status:string,activity?:object,message?:string,retryable?:boolean}} */ ({
      status: "loading",
      activity: null,
    }),
  );
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    const normalized = domain?.trim().toLowerCase() ?? "";
    if (normalized === "") {
      setState({
        status: "error",
        activity: null,
        message: "The monitored domain is invalid.",
        retryable: false,
      });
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
          retryable: true,
        });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [domain, rangeDays, request, retryToken]);

  return (
    <section
      className="grid min-w-0 gap-6 text-ink"
      data-screen="domain-spf-activity"
      data-v2-list="domain-spf-activity"
      aria-labelledby="domain-spf-activity-heading"
    >
      <header className="flex flex-wrap items-end justify-between gap-4 border-b border-border pb-5">
        <div>
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Stored report evidence
          </p>
          <h1 className="mt-1 text-lg font-semibold" id="domain-spf-activity-heading">
            SPF activity for {domain}
          </h1>
          <p className="mt-1 text-sm text-ink-soft">
            Compare current SPF authorization with sending sources observed in retained aggregate
            reports.
          </p>
        </div>
        <label className="grid gap-1 text-xs text-ink-muted" htmlFor="spf-activity-window">
          Observation window
          <select
            className="h-7 min-h-0 border border-border bg-raised px-2 py-0 text-sm text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            id="spf-activity-window"
            value={rangeDays}
            onChange={(event) => setRangeDays(Number(event.target.value))}
          >
            <option value={7}>7 days</option>
            <option value={30}>30 days</option>
            <option value={90}>90 days</option>
          </select>
        </label>
      </header>
      {state.status === "loading" ? <p aria-live="polite">Loading SPF activity…</p> : null}
      {state.status === "error" ? (
        <SurfaceError
          detail={state.message}
          onRetry={state.retryable ? () => setRetryToken((current) => current + 1) : undefined}
          title="SPF activity is unavailable"
        />
      ) : null}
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
