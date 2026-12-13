import { StatusWord } from "@m7kni/ui";
import { ArrowClockwiseIcon, InfoIcon, KeyIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";

import { partitionDkimKeys } from "../features/assessments/selector-visibility.js";
import { defaultFetch } from "../shared/fetcher.ts";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { calloutClass } from "./shell-primitives.jsx";
import { SurfaceError } from "./surface-shared.jsx";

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
  if (keys.length === 0)
    return (
      <section className={calloutClass()} role="status">
        <h2 className="text-sm font-semibold">No DKIM key observations yet</h2>
        <p className="mt-1 text-sm text-ink-soft">
          Run and retain a DNS snapshot after the selector has been discovered. This screen does not
          perform a fresh DNS lookup.
        </p>
      </section>
    );
  return (
    <ul
      aria-label={`DKIM key history for ${domain}`}
      className="grid min-w-0 gap-4"
      data-v2-list-items="dkim-keys"
    >
      {keys.map((key) => (
        <li
          className="border-y border-border bg-surface px-6 py-4"
          data-v2-list-item
          key={`${key.lookupName}:${key.lastObservedAt}`}
        >
          <div className="flex items-start gap-2">
            <KeyIcon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-ink-muted" />
            <div className="min-w-0">
              <h2 className="font-mono text-base font-semibold">
                <code>{key.selector}</code>
              </h2>
              <dl className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
                <Datum label="Lookup name">
                  <code>{key.lookupName}</code>
                </Datum>
                <Datum label="First observed">{formatTimestamp(key.firstObservedAt)}</Datum>
                <Datum label="Key age">
                  {key.ageDays === null
                    ? "Unavailable"
                    : `${key.ageDays} day${key.ageDays === 1 ? "" : "s"}`}
                </Datum>
                <Datum label="Last material change">{formatTimestamp(key.lastChangedAt)}</Datum>
                <Datum label="Latest observation">{formatTimestamp(key.lastObservedAt)}</Datum>
              </dl>
              {key.providerManaged ? (
                <p className="mt-4 flex gap-2 text-sm text-ink-soft">
                  <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ink-muted" />
                  Provider-managed CNAME delegation{key.cnameTarget ? ` to ${key.cnameTarget}` : ""}
                  .
                </p>
              ) : null}
              <AgeGuidance value={key.ageGuidance} />
              <p className="mt-3 text-sm text-ink-soft">
                {key.rotations.length === 0
                  ? "No material key rotation has been observed."
                  : `${key.rotations.length} material key rotation${key.rotations.length === 1 ? "" : "s"} observed; latest at ${formatTimestamp(key.lastChangedAt)}.`}
              </p>
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}
export function DualSelectorRotationGuidance() {
  return (
    <section
      aria-labelledby="dkim-rotation-guidance-heading"
      className="border-y border-border bg-surface px-6 py-4"
    >
      <div className="flex items-start gap-2">
        <ArrowClockwiseIcon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-ink-muted" />
        <div>
          <h2 className="text-base font-semibold" id="dkim-rotation-guidance-heading">
            Rotate without a delivery gap
          </h2>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-ink-soft">
            <li>Publish and verify the replacement selector first.</li>
            <li>Sign with both selectors during the overlap.</li>
            <li>Retire the previous selector only after mail already in flight has cleared.</li>
          </ol>
        </div>
      </div>
    </section>
  );
}
export default function DomainDkimKeysPage({ domain, request = defaultFetch }) {
  const [state, setState] = useState(
    /** @type {{status:string,message?:string,retryable?:boolean,keys?:object[],hiddenCount?:number}} */ ({
      status: "loading",
      keys: [],
    }),
  );
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    const normalizedDomain = domain?.trim().toLowerCase() ?? "";
    if (normalizedDomain === "") {
      setState({
        status: "error",
        keys: [],
        message: "The monitored domain is invalid.",
        retryable: false,
      });
      return undefined;
    }
    const controller = new AbortController();
    let cancelled = false;
    setState({ status: "loading", keys: [] });
    const options = {
      headers: { accept: "application/json" },
      signal: controller.signal,
    };
    void Promise.all([
      request(dkimKeysHref(normalizedDomain), options).then(async (response) => {
        const body = await response.json().catch(() => null);
        if (!response.ok || !isDkimKeysResponse(body))
          throw new Error(body?.error?.message ?? "DKIM key history could not be loaded.");
        return body.data.keys;
      }),
      request(
        `/api/v1/assessment-surface?policyDomain=${encodeURIComponent(normalizedDomain)}&rangeDays=30`,
        options,
      ).then(async (response) => {
        const body = await response.json().catch(() => null);
        const health = body?.data?.selectorHealth;
        if (
          !response.ok ||
          body?.status !== "ok" ||
          health?.policyDomain !== normalizedDomain ||
          !Array.isArray(health?.selectors) ||
          !health.selectors.every(
            (selector) =>
              typeof selector.selector === "string" &&
              Array.isArray(selector.discoverySources) &&
              typeof selector.dnsState === "string",
          )
        )
          throw new Error("DKIM selector provenance could not be loaded.");
        return health.selectors;
      }),
    ])
      .then(([keys, selectors]) => {
        if (
          keys.some(
            (key) =>
              !["present", "ambiguous"].includes(key.state) &&
              key.firstObservedAt == null &&
              !selectors.some((selector) => selector.selector === key.selector),
          )
        )
          throw new Error("DKIM selector provenance is incomplete.");
        if (!cancelled) setState({ status: "ready", ...partitionDkimKeys(keys, selectors) });
      })
      .catch((error) => {
        if (cancelled || error?.name === "AbortError") return;
        setState({
          status: "error",
          keys: [],
          message: error instanceof Error ? error.message : "DKIM key history could not be loaded.",
          retryable: true,
        });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [domain, request, retryToken]);
  return (
    <section
      aria-labelledby="domain-dkim-keys-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="domain-dkim-keys"
      data-v2-list="dkim-keys"
    >
      <header className="border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Stored DNS evidence
        </p>
        <h1 className="mt-1 text-lg font-semibold" id="domain-dkim-keys-heading">
          DKIM keys for {domain}
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          This history is derived from stored DNS snapshots. A failed or missing snapshot does not
          create a rotation event.
        </p>
      </header>
      {state.status === "loading" ? (
        <p className={calloutClass({ className: "text-sm text-ink-soft" })} aria-live="polite">
          Loading DKIM key history…
        </p>
      ) : null}
      {state.status === "error" ? (
        <SurfaceError
          detail={state.message}
          onRetry={state.retryable ? () => setRetryToken((current) => current + 1) : undefined}
          title="DKIM key history is unavailable"
        />
      ) : null}
      {state.status === "ready" ? (
        <>
          {state.hiddenCount > 0 ? (
            <p className="text-sm text-ink-soft" role="status">
              {state.hiddenCount} catalogue-only selector probe{state.hiddenCount === 1 ? "" : "s"}{" "}
              without key evidence. These are not observed signing selectors or DKIM failures.
            </p>
          ) : null}
          <DkimKeyObservationList domain={domain} keys={state.keys} />
        </>
      ) : null}
      <DualSelectorRotationGuidance />
    </section>
  );
}
function Datum({ label, children }) {
  return (
    <div>
      <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
        {label}
      </dt>
      <dd className="mt-1 break-words text-sm text-ink">{children}</dd>
    </div>
  );
}
function AgeGuidance({ value }) {
  if (value === "current")
    return <StatusWord data-dkim-age-guidance={value} note={ageGuidanceCopy[value]} status="ok" />;
  if (value === "rotate-now")
    return (
      <StatusWord data-dkim-age-guidance={value} note={ageGuidanceCopy[value]} status="fail" />
    );
  if (value === "plan-rotation")
    return (
      <StatusWord data-dkim-age-guidance={value} note={ageGuidanceCopy[value]} status="warn" />
    );
  return (
    <p className="mt-3 text-sm text-ink-soft" data-dkim-age-guidance={value}>
      {ageGuidanceCopy[value]}
    </p>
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
