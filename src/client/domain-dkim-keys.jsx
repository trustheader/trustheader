import { Button, StatusWord } from "@m7kni/ui";
import { ArrowClockwiseIcon, InfoIcon, KeyIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { partitionDkimKeys } from "../features/assessments/selector-visibility.js";
import { defaultFetch } from "../shared/fetcher.ts";
import {
  FieldError,
  formApiError,
  FormError,
  FormValidationError,
  useFormValidation,
  validationControlClass,
} from "./form-validation.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { calloutClass, RouteLoadingState } from "./shell-primitives.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";
import { pageDomain, requestData, SurfaceError, useLoad } from "./surface-shared.jsx";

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
async function loadDkimKeys(domain, request, signal) {
  const policyDomain = pageDomain(domain);
  const [{ keys, monitoredSelectors = [] }, { selectorHealth }] = await Promise.all([
    requestData(dkimKeysHref(policyDomain), {
      request,
      signal,
      validate: (data) =>
        Array.isArray(data?.keys) &&
        (data.monitoredSelectors === undefined ||
          (Array.isArray(data.monitoredSelectors) &&
            data.monitoredSelectors.every((selector) => typeof selector === "string"))),
      fallbackError: "DKIM key history could not be loaded.",
    }),
    requestData(
      `/api/v1/assessment-surface?policyDomain=${encodeURIComponent(policyDomain)}&rangeDays=30`,
      {
        request,
        signal,
        validate: (data) => isSelectorHealth(data?.selectorHealth, policyDomain),
        fallbackError: "DKIM selector provenance could not be loaded.",
      },
    ),
  ]);
  const { selectors } = selectorHealth;
  if (
    keys.some(
      (key) =>
        !["present", "ambiguous"].includes(key.state) &&
        key.firstObservedAt == null &&
        !selectors.some((selector) => selector.selector === key.selector),
    )
  )
    throw new Error("DKIM selector provenance is incomplete.");
  return { ...partitionDkimKeys(keys, selectors), monitoredSelectors };
}

export default function DomainDkimKeysPage({
  domain,
  request = defaultFetch,
  canManageSelectors = false,
}) {
  const state = useLoad(
    useCallback((signal) => loadDkimKeys(domain, request, signal), [domain, request]),
  );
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
      {state.status === "loading" ? <RouteLoadingState label="Loading DKIM key history" /> : null}
      {state.status === "error" ? (
        <SurfaceError
          detail={state.detail}
          onRetry={state.retry}
          title="DKIM key history is unavailable"
        />
      ) : null}
      {state.status === "ready" ? (
        <>
          {canManageSelectors || state.data.monitoredSelectors.length > 0 ? (
            <MonitoredDkimSelectors
              key={domain}
              domain={domain}
              request={request}
              selectors={state.data.monitoredSelectors}
              canManage={canManageSelectors}
              onChange={async (signal) => {
                const data = await loadDkimKeys(domain, request, signal);
                if (!signal.aborted) state.setData(data);
              }}
            />
          ) : null}
          {state.data.hiddenCount > 0 ? (
            <p className="text-sm text-ink-soft" role="status">
              {state.data.hiddenCount} catalogue-only selector probe
              {state.data.hiddenCount === 1 ? "" : "s"} without key evidence. These are not observed
              signing selectors or DKIM failures.
            </p>
          ) : null}
          <DkimKeyObservationList domain={domain} keys={state.data.keys} />
        </>
      ) : null}
      <DualSelectorRotationGuidance />
    </section>
  );
}
function MonitoredDkimSelectors({ domain, request, selectors, canManage, onChange }) {
  const [busy, setBusy] = useState(false);
  const mutation = useRef(null);
  const selectorInput = useRef(null);
  const hintId = useId();
  const announce = useStatusAnnouncement();
  const validation = useFormValidation();
  useEffect(() => () => mutation.current?.abort(), []);

  async function mutate(method, selector, trigger) {
    if (mutation.current !== null) return;
    validation.clear();
    const adding = method === "POST";
    const fallbackError = "The monitored selector could not be saved.";
    const path = dkimKeysHref(pageDomain(domain));
    const controller = new globalThis.AbortController();
    const { signal } = controller;
    mutation.current = controller;
    setBusy(true);
    try {
      if (adding && selector.trim() === "")
        throw new FormValidationError("Enter a valid DKIM selector");
      const response = await request(
        adding ? path : `${path}&selector=${encodeURIComponent(selector)}`,
        adding
          ? {
              signal,
              method: "POST",
              headers: { accept: "application/json", "content-type": "application/json" },
              body: JSON.stringify({ selector }),
            }
          : { signal, method: "DELETE", headers: { accept: "application/json" } },
      );
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.status !== "ok")
        throw formApiError(response.status, body, fallbackError);
      const savedSelector = body.data?.selector;
      if (typeof savedSelector !== "string") throw new Error(fallbackError);
      if (signal.aborted) return;
      if (adding) validation.formRef.current?.reset();
      const input = selectorInput.current;
      if (input?.ownerDocument.activeElement === trigger) input.focus();
      announce(`Monitored selector ${savedSelector} ${adding ? "added" : "removed"}.`);
      await onChange(signal).catch(() => {
        throw new Error(
          "Selector updated, but DKIM key history could not refresh. Reload to check it.",
        );
      });
    } catch (failure) {
      if (signal.aborted) return;
      // A rejected add request has only one editable field. Remove failures stay form-level.
      const error =
        adding && failure instanceof FormValidationError
          ? new FormValidationError(failure.message, { selector: failure.message })
          : failure;
      validation.showError(error, adding ? ["selector"] : [], fallbackError);
    } finally {
      if (!signal.aborted) {
        mutation.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <section aria-labelledby="monitored-dkim-heading" className={calloutClass()}>
      <h2 id="monitored-dkim-heading" className="text-sm font-semibold">
        Monitored DKIM selectors
      </h2>
      <p className="mt-1 text-sm text-ink-soft" id={hintId}>
        Added selectors are checked in future DNS snapshots. Removing a selector keeps its stored
        observations and does not stop checks for selectors discovered by other means.
      </p>
      {canManage ? (
        <form
          className="mt-3"
          noValidate
          ref={validation.formRef}
          onSubmit={(event) => {
            event.preventDefault();
            void mutate(
              "POST",
              String(new FormData(event.currentTarget).get("selector") ?? ""),
              event.nativeEvent.submitter,
            );
          }}
        >
          <div className="flex flex-wrap items-end gap-2">
            <label className="grid min-w-0 gap-1 text-sm">
              DKIM selector
              <input
                {...validation.fieldAttributes("selector", hintId)}
                autoComplete="off"
                className={`rounded border border-border bg-surface px-2 py-1 font-mono ${validationControlClass}`}
                maxLength={253}
                name="selector"
                onChange={() => validation.clearField("selector")}
                readOnly={busy}
                ref={selectorInput}
                required
                spellCheck={false}
              />
            </label>
            <Button
              aria-disabled={busy}
              className="aria-disabled:opacity-50"
              size="sm"
              type="submit"
            >
              Add selector
            </Button>
          </div>
          <FieldError {...validation.fieldError("selector")} />
          <FormError feedback={validation.feedback} announcement={validation.announcement} />
        </form>
      ) : null}
      {selectors.length === 0 ? (
        <p className="mt-3 text-sm text-ink-soft">No selectors added.</p>
      ) : (
        <ul className="mt-3 grid gap-2">
          {selectors.map((selector) => (
            <li key={selector} className="flex flex-wrap items-center gap-2">
              <code className="min-w-0 break-all">{selector}</code>
              {canManage ? (
                <Button
                  aria-disabled={busy}
                  aria-label={`Remove selector ${selector}`}
                  className="aria-disabled:opacity-50"
                  onClick={(event) => void mutate("DELETE", selector, event.currentTarget)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  Remove
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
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
function isSelectorHealth(health, policyDomain) {
  return (
    health?.policyDomain === policyDomain &&
    Array.isArray(health.selectors) &&
    health.selectors.every(
      (selector) =>
        typeof selector.selector === "string" &&
        Array.isArray(selector.discoverySources) &&
        typeof selector.dnsState === "string",
    )
  );
}
function formatTimestamp(value) {
  if (value === null) return "Not yet available";
  return formatOperatorTimestamp(value);
}
