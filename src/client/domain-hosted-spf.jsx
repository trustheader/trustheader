import { ulid } from "ulid";
import { CopyButton } from "./copy-button.jsx";
import { InfoIcon, WarningIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { Button, calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

const SPF_VIEW_STATES = Object.freeze(["pending", "active", "failed", "stale", "rollback"]);
const LOOKUP_LIMIT = 10;
const LOOKUP_WARNING_AT = 9;

export function hostedSpfHref(domain) {
  return `/api/v1/domains/${encodeURIComponent(domain)}/hosted-spf`;
}

export async function loadHostedSpf(domain, request = defaultFetch, signal = undefined) {
  const normalized = normalizeDomain(domain);
  if (normalized === "") throw new Error("The monitored domain is invalid.");

  const response = await request(hostedSpfHref(normalized), {
    headers: { accept: "application/json" },
    signal,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    const error = new Error(
      body?.error?.message ?? `Hosted SPF data could not be loaded (${response.status}).`,
    );
    throw Object.assign(error, { status: response.status, code: body?.error?.code ?? null });
  }
  if (!validHostedSpfData(body.data, normalized)) {
    throw new Error("Hosted SPF response was invalid.");
  }
  return body.data;
}

export default function DomainHostedSpfPage({ domain, request = defaultFetch }) {
  const normalizedDomain = normalizeDomain(domain);
  const [state, setState] = useState(() => initialState(normalizedDomain));
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    if (normalizedDomain === "") {
      setState({ status: "error", message: "The monitored domain is invalid." });
      return undefined;
    }

    const controller = new AbortController();
    let cancelled = false;
    setState({ status: "loading" });
    void loadHostedSpf(normalizedDomain, request, controller.signal)
      .then((data) => {
        if (!cancelled) setState({ status: "ready", data });
      })
      .catch((error) => {
        if (cancelled || error?.name === "AbortError") return;
        if (error?.status === 503 && error?.code === "configuration-error") {
          setState({
            status: "unbound",
            message:
              error instanceof Error
                ? error.message
                : "Hosted SPF publication is not enabled in this environment.",
          });
          return;
        }
        setState({
          status: "error",
          message: error instanceof Error ? error.message : "Hosted SPF data could not be loaded.",
        });
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [normalizedDomain, request, retryToken]);

  const retry = () => setRetryToken((current) => current + 1);
  const pageData = state.status === "ready" ? state.data : null;
  return (
    <section
      aria-labelledby="hosted-spf-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="domain-hosted-spf"
      data-hosted-spf-status={pageData ? statusForData(pageData) : undefined}
      data-lookup-budget={pageData ? lookupBudgetFor(pageData) : undefined}
      data-v2-editor="hosted-spf"
      data-v2-list="hosted-spf"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Hosted policy
        </p>
        <h1 className="text-lg font-semibold text-ink" id="hosted-spf-heading">
          Hosted SPF
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Automatic mode resolves provider ranges and refreshes the hosted TXT record daily. Dynamic
          terms stay in the parent policy. Review and publish the proposed parent record in your DNS
          zone. Manual targets keep their configured ranges.
        </p>
      </header>
      <section className="border-y border-border bg-surface px-6 py-4">
        <p className="text-sm text-ink-soft">
          A change remains pending until the exact hosted TXT value is read back from the
          authoritative service and an independent recursive resolver. If verification is stale or
          fails, the last known-good record remains active and no customer-zone record is changed.
        </p>
      </section>
      {(pageData?.state === "absent" || pageData?.activeRevisionId === null) && (
        <Button
          onClick={async () => {
            setState({ status: "loading" });
            try {
              const response = await request(hostedSpfHref(normalizedDomain), {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ automatic: true, operationId: ulid() }),
              });
              if (!response.ok) throw new Error();
              retry();
            } catch {
              setState({
                status: "error",
                message:
                  "Could not publish the hosted record. Check that the current SPF policy has eligible ranges and a terminal all.",
              });
            }
          }}
        >
          Publish automatic hosted target
        </Button>
      )}
      <HostedSpfState
        domain={normalizedDomain}
        data={state.status === "ready" ? state.data : undefined}
        onRetry={retry}
        state={state}
      />
    </section>
  );
}

export function HostedSpfState({ domain, data, onRetry = undefined, state = undefined }) {
  if (state?.status === "loading") {
    return <RouteLoadingState label="Loading hosted SPF state" />;
  }
  if (state?.status === "unbound") {
    return <UnboundHostedSpf domain={domain} detail={state.message} />;
  }
  if (state?.status === "error") {
    const { message } = state;
    return <HostedSpfErrorState message={message} onRetry={onRetry} />;
  }
  if (!validHostedSpfData(data, normalizeDomain(domain))) {
    return <HostedSpfErrorState message="Hosted SPF response was invalid." onRetry={onRetry} />;
  }
  if (data.state === "absent") return <UnconfiguredHostedSpf domain={domain} />;
  return <ConfiguredHostedSpf data={data} domain={domain} />;
}

function HostedSpfErrorState({ message, onRetry }) {
  return (
    <ErrorState
      title="Hosted SPF data could not load"
      action={
        typeof onRetry === "function" ? (
          <Button aria-label="Try again to load hosted SPF data" onClick={onRetry}>
            Try again
          </Button>
        ) : null
      }
    >
      {message}
    </ErrorState>
  );
}

function UnboundHostedSpf({ domain, detail }) {
  return (
    <section
      className={calloutClass({ className: "flex gap-3" })}
      data-hosted-spf-status="unbound"
      role="status"
    >
      <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ink-muted" />
      <div>
        <h2 className="text-sm font-semibold text-ink">
          Hosted SPF publication is not enabled in this environment
        </h2>
        <p className="mt-1 text-sm text-ink-soft">
          {detail ||
            `No hosted SPF publication service is bound for ${domain || "this domain"}. Existing customer DNS SPF records remain unchanged.`}
        </p>
      </div>
    </section>
  );
}

function UnconfiguredHostedSpf({ domain }) {
  return (
    <section
      className={calloutClass({ className: "flex gap-3" })}
      data-hosted-spf-status="absent"
      role="status"
    >
      <InfoIcon aria-hidden="true" className="mt-0.5 size-4 text-ink-muted" />
      <div>
        <h2 className="text-sm font-semibold text-ink">Hosted SPF is not configured</h2>
        <p className="mt-1 text-sm text-ink-soft">
          No hosted target is active for {domain || "this domain"}.
        </p>
      </div>
    </section>
  );
}

function ConfiguredHostedSpf({ data, domain }) {
  const status = data.status;
  const lookupAfter = integerOrNull(data.lookupCountAfter);
  const lookupBand = lookupBandFor(lookupAfter);
  const target = hostedTarget(data);
  const activeValue = textOrNull(data.txtValue ?? data.activeValue);
  const parentValue = textOrNull(data.parentSpfAfter);
  const budgetAttribute = lookupAfter === null ? "unavailable" : `${lookupAfter}/${LOOKUP_LIMIT}`;
  const statusHeading = hostedSpfStatusHeading(status);

  return (
    <section
      className="grid min-w-0 gap-6"
      data-hosted-spf-status={status}
      data-lookup-budget={budgetAttribute}
      data-v2-hosted-spf="configured"
    >
      <section className={calloutClass()} role="status">
        <h2 className="text-sm font-semibold text-ink">{statusHeading}</h2>
        <p className="mt-1 text-sm text-ink-soft">{hostedSpfStatusDescription(status, domain)}</p>
        {data.failureDetail || data.failureCode ? (
          <p className="mt-2 text-sm text-ink-soft">
            Verification detail: {data.failureDetail || data.failureCode}.
          </p>
        ) : null}
      </section>

      <LookupBudget data={data} band={lookupBand} lookupAfter={lookupAfter} />

      <section className="grid min-w-0 gap-4 border-y border-border bg-surface px-6 py-4">
        <div>
          <h2 className="text-base font-semibold text-ink">Packed range tail record</h2>
          <p className="mt-1 text-sm text-ink-soft">
            The opaque hosted target carries the packed source ranges and ends with{" "}
            <code>-all</code>.
          </p>
          {target ? (
            <p className="mt-2 break-all font-mono text-sm text-ink" data-hosted-spf-target>
              {target}
            </p>
          ) : (
            <p className="mt-2 text-sm text-ink-soft">The hosted target is unavailable.</p>
          )}
        </div>
        <RecordValue label="Hosted TXT value" value={activeValue} unavailable="Not available" />
        <RecordValue
          label="Customer SPF after hosted include"
          value={parentValue}
          unavailable="Not available"
        />
        <dl className="grid min-w-0 gap-3 text-sm sm:grid-cols-3">
          <ProjectionMetric label="Source ranges" value={sourceCount(data)} />
          <ProjectionMetric label="Packed length" value={packedLength(data)} />
          <ProjectionMetric label="Last verified" value={verifiedAt(data.lastVerifiedAt)} />
        </dl>
        {status === "pending" && integerOrNull(data.pendingAgeSeconds) !== null ? (
          <p className="text-sm text-ink-soft">
            Pending for{" "}
            <strong className="font-medium text-ink">{formatAge(data.pendingAgeSeconds)}</strong>.
            The exact hosted value is still awaiting verification.
          </p>
        ) : null}
      </section>
    </section>
  );
}

function LookupBudget({ band, data, lookupAfter }) {
  const voidLookups = integerOrNull(data.voidLookupCount);
  if (lookupAfter === null) {
    return (
      <section
        aria-label="SPF lookup budget"
        className="border-y border-border bg-surface px-6 py-4"
        data-lookup-band="unavailable"
      >
        <div className="flex gap-3">
          <WarningIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warn" />
          <div>
            <h2 className="text-sm font-semibold text-ink">SPF lookup budget unavailable</h2>
            <p className="mt-1 text-sm text-ink-soft">
              Lookup budget could not be verified from the hosted SPF response.
            </p>
          </div>
        </div>
      </section>
    );
  }

  const clamped = Math.min(LOOKUP_LIMIT, Math.max(0, lookupAfter));
  return (
    <section
      aria-label="SPF lookup budget"
      className="border-y border-border bg-surface px-6 py-4"
      data-lookup-band={band}
    >
      <div className="flex gap-3">
        {band === "ok" ? (
          <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ink-muted" />
        ) : (
          <WarningIcon
            aria-hidden="true"
            className={`mt-0.5 size-4 shrink-0 ${band === "fail" ? "text-fail" : "text-warn"}`}
          />
        )}
        <div className="grid gap-1">
          <h2 className="text-sm font-semibold text-ink">SPF lookup budget</h2>
          <p className="text-sm text-ink-soft">
            <strong className="font-medium text-ink">
              {lookupAfter} of {LOOKUP_LIMIT} SPF lookups used
            </strong>
          </p>
          <meter
            aria-hidden="true"
            className="h-2 w-full accent-ink"
            max={LOOKUP_LIMIT}
            min="0"
            value={clamped}
          />
          {band === "warn" ? (
            <p className="text-sm text-warn">
              Warning band:{" "}
              {lookupAfter >= LOOKUP_LIMIT
                ? "the ten-lookup ceiling is in use; no additional lookup remains."
                : "one lookup remains."}
            </p>
          ) : null}
          {band === "fail" ? (
            <p className="text-sm text-fail">
              Failure band: The SPF lookup ceiling has been reached.
            </p>
          ) : null}
          {voidLookups !== null ? (
            <p className="text-xs text-ink-muted">Void lookups: {voidLookups} of 2 allowed.</p>
          ) : null}
        </div>
      </div>
    </section>
  );
}

function RecordValue({ label, value, unavailable }) {
  return (
    <div className="grid gap-1">
      <h3 className="text-xs font-medium tracking-label text-ink-muted uppercase">{label}</h3>
      {value ? (
        <>
          <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-sm text-ink">
            {value}
          </pre>
          <CopyButton key={value} label={`Copy ${label}`} value={value} />
        </>
      ) : (
        <p className="text-sm text-ink-soft">{unavailable}</p>
      )}
    </div>
  );
}

function ProjectionMetric({ label, value }) {
  return (
    <div>
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="mt-1 font-mono text-sm text-ink">{value}</dd>
    </div>
  );
}

/** @returns {{status:string, message?:string, data?:{policyDomain:string,state?:'absent',activeRevisionId?:string|null}}} */
function initialState(domain) {
  if (typeof document === "undefined") {
    return { status: "ready", data: { policyDomain: domain, state: "absent" } };
  }
  return { status: "loading" };
}

function normalizeDomain(domain) {
  return typeof domain === "string" ? domain.trim().toLowerCase() : "";
}

function statusForData(data) {
  return data.state === "absent" ? "absent" : data.status;
}

function lookupBudgetFor(data) {
  if (data.state === "absent") return undefined;
  const lookupAfter = integerOrNull(data.lookupCountAfter);
  return lookupAfter === null ? "unavailable" : `${lookupAfter}/${LOOKUP_LIMIT}`;
}

export function validHostedSpfData(value, expectedDomain = undefined) {
  if (value === null || typeof value !== "object" || typeof value.policyDomain !== "string") {
    return false;
  }
  if (
    expectedDomain !== undefined &&
    normalizeDomain(value.policyDomain) !== normalizeDomain(expectedDomain)
  ) {
    return false;
  }
  if (value.state === "absent") return true;
  return SPF_VIEW_STATES.includes(value.status) && hostedTarget(value) !== null;
}

function hostedTarget(data) {
  const target = data?.targetName ?? data?.targetId;
  return textOrNull(target);
}

function textOrNull(value) {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function integerOrNull(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function lookupBandFor(value) {
  if (value === null) return "unavailable";
  if (value > LOOKUP_LIMIT) return "fail";
  if (value >= LOOKUP_WARNING_AT) return "warn";
  return "ok";
}

function sourceCount(data) {
  const count = integerOrNull(data.sourceCount);
  if (count !== null) return count;
  if (Array.isArray(data.sourceCidrs)) return data.sourceCidrs.length;
  return "Unavailable";
}

function packedLength(data) {
  const length = integerOrNull(data.packedLength);
  return length === null ? "Unavailable" : `${length} bytes`;
}

function verifiedAt(value) {
  return value ? formatOperatorTimestamp(value) : "Not yet verified";
}

function hostedSpfStatusHeading(status) {
  if (status === "active") return "Hosted SPF is active";
  if (status === "pending") return "Hosted SPF change is pending verification";
  if (status === "failed") return "Hosted SPF change failed";
  if (status === "stale") return "Hosted SPF verification is stale";
  return "Hosted SPF rollback is pending verification";
}

function hostedSpfStatusDescription(status, domain) {
  if (status === "active") {
    return `The hosted target for ${domain} is active after exact value verification.`;
  }
  if (status === "pending") {
    return `A hosted SPF change for ${domain} is waiting for authoritative and recursive readback.`;
  }
  if (status === "failed") {
    return `The latest hosted SPF change for ${domain} failed verification; the last known-good value remains visible when available.`;
  }
  if (status === "stale") {
    return `Verification for ${domain} is stale; treat the hosted value as requiring operator review.`;
  }
  return `A hosted SPF rollback for ${domain} is awaiting verification; the last known-good value remains visible when available.`;
}

function formatAge(seconds) {
  const value = integerOrNull(seconds);
  if (value === null) return "an unknown duration";
  if (value < 60) return `${value} second${value === 1 ? "" : "s"}`;
  const minutes = Math.floor(value / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}
