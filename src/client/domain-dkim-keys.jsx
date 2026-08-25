import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { EmptyState } from "./design-system.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";

const ageGuidanceCopy = {
  current: "Observed for less than 180 days.",
  "plan-rotation":
    "Observed for 180 days or more. Plan a rotation before the key reaches one year.",
  "rotate-now": "Observed for 365 days or more. Rotate this directly managed key now.",
  "provider-managed":
    "This selector is CNAME-delegated and managed by its provider. It is excluded from long-lived-key warnings.",
  unavailable: "Key age is unavailable until an unambiguous key observation is recorded.",
};

export function dkimKeysHref(domain) {
  return `/api/v1/dkim-keys?policyDomain=${encodeURIComponent(domain)}`;
}

export function DkimKeyObservationList({ domain, keys }) {
  if (keys.length === 0) {
    return (
      <EmptyState
        title="No DKIM key observations yet"
        detail="Run and retain a DNS snapshot after the selector has been discovered. This screen does not perform a fresh DNS lookup."
      />
    );
  }

  return (
    <ul className="domain-dkim-key-list" aria-label={`DKIM key history for ${domain}`}>
      {keys.map((key) => (
        <li key={`${key.lookupName}:${key.lastObservedAt}`} className="domain-dkim-key-card">
          <h2>
            <code>{key.selector}</code>
          </h2>
          <dl>
            <div>
              <dt>Lookup name</dt>
              <dd>
                <code>{key.lookupName}</code>
              </dd>
            </div>
            <div>
              <dt>First observed</dt>
              <dd>{formatTimestamp(key.firstObservedAt)}</dd>
            </div>
            <div>
              <dt>Key age</dt>
              <dd>{key.ageDays === null ? "Unavailable" : `${key.ageDays} days`}</dd>
            </div>
            <div>
              <dt>Last material change</dt>
              <dd>{formatTimestamp(key.lastChangedAt)}</dd>
            </div>
            <div>
              <dt>Latest observation</dt>
              <dd>{formatTimestamp(key.lastObservedAt)}</dd>
            </div>
          </dl>
          {key.providerManaged ? (
            <p className="notice notice-info">
              Provider-managed CNAME delegation{key.cnameTarget ? ` to ${key.cnameTarget}` : ""}.
            </p>
          ) : null}
          <p data-dkim-age-guidance={key.ageGuidance}>{ageGuidanceCopy[key.ageGuidance]}</p>
          {key.rotations.length === 0 ? (
            <p>No material key rotation has been observed.</p>
          ) : (
            <p>
              {key.rotations.length} material key rotation{key.rotations.length === 1 ? "" : "s"}{" "}
              observed; latest at {formatTimestamp(key.lastChangedAt)}.
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

export function DualSelectorRotationGuidance() {
  return (
    <section
      className="domain-dkim-rotation-guidance"
      aria-labelledby="dkim-rotation-guidance-heading"
    >
      <h2 id="dkim-rotation-guidance-heading">Rotate without a delivery gap</h2>
      <ol>
        <li>Publish and verify the replacement selector first.</li>
        <li>Sign with both selectors during the overlap.</li>
        <li>Retire the previous selector only after mail already in flight has cleared.</li>
      </ol>
    </section>
  );
}

export default function DomainDkimKeysPage({ domain, request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading", keys: [] });

  useEffect(() => {
    const normalizedDomain = domain?.trim().toLowerCase() ?? "";
    if (normalizedDomain === "") {
      setState({ status: "error", keys: [], message: "The monitored domain is invalid." });
      return undefined;
    }

    const controller = new AbortController();
    let cancelled = false;
    setState({ status: "loading", keys: [] });
    void request(dkimKeysHref(normalizedDomain), {
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (!response.ok || !isDkimKeysResponse(body)) {
          throw new Error(body?.error?.message ?? "DKIM key history could not be loaded.");
        }
        if (!cancelled) setState({ status: "ready", keys: body.data.keys });
      })
      .catch((error) => {
        if (cancelled || error?.name === "AbortError") return;
        setState({
          status: "error",
          keys: [],
          message: error instanceof Error ? error.message : "DKIM key history could not be loaded.",
        });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [domain, request]);

  return (
    <section data-screen="domain-dkim-keys" aria-labelledby="domain-dkim-keys-heading">
      <h1 id="domain-dkim-keys-heading">DKIM keys for {domain}</h1>
      <p className="muted">
        This history is derived from stored DNS snapshots. A failed or missing snapshot does not
        create a rotation event.
      </p>
      {state.status === "loading" ? <p aria-live="polite">Loading DKIM key history…</p> : null}
      {state.status === "error" ? <p role="alert">{state.message}</p> : null}
      {state.status === "ready" ? (
        <DkimKeyObservationList domain={domain} keys={state.keys} />
      ) : null}
      <DualSelectorRotationGuidance />
    </section>
  );
}

function isDkimKeysResponse(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.status === "ok" &&
    value.data !== null &&
    typeof value.data === "object" &&
    Array.isArray(value.data.keys)
  );
}

function formatTimestamp(value) {
  if (value === null) return "Not yet available";
  return formatOperatorTimestamp(value);
}
