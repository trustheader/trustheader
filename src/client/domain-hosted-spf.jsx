import { InfoIcon, WarningIcon } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { ulid } from "ulid";

import { defaultFetch } from "../shared/fetcher.ts";
import { AlertDialog, closeAlertDialog } from "./alert-dialog.jsx";
import { CopyButton } from "./copy-button.jsx";
import { isCapabilityUnavailable, useInstanceCapabilities } from "./instance-capabilities.jsx";
import { formatOperatorTimestamp, Timestamp } from "./presentation.jsx";
import { Button, calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";
import { useLoad } from "./surface-shared.jsx";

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

/** The page's state. A deployment that cannot publish hosted SPF is a state to show, not a failure. */
async function loadHostedSpfState(domain, request, signal) {
  try {
    return { status: "ready", data: await loadHostedSpf(domain, request, signal) };
  } catch (error) {
    if (error?.status === 503 && error?.code === "configuration-error") {
      return { status: "unbound", message: error.message };
    }
    throw error;
  }
}

export default function DomainHostedSpfPage({ domain, request = defaultFetch }) {
  const announce = useStatusAnnouncement();
  const capabilities = useInstanceCapabilities();
  const dnsPublicationUnavailable = isCapabilityUnavailable(capabilities, "dns_publication");
  const normalizedDomain = normalizeDomain(domain);
  const loaded = useLoad(
    useMemo(
      () =>
        dnsPublicationUnavailable
          ? null
          : (signal) => loadHostedSpfState(normalizedDomain, request, signal),
      [dnsPublicationUnavailable, normalizedDomain, request],
    ),
  );
  const [previewState, setPreviewState] = useState(
    /** @type {{domain:string, status:"loading"|"ready"|"error", preview?:any, message?:string}|null} */ (
      null
    ),
  );
  const [publication, setPublication] = useState(
    /** @type {{domain:string, status:"loading"|"error", message?:string}|null} */ (null),
  );
  const [exitState, setExitState] = useState(
    /** @type {{domain:string, status:"loading"|"ready"|"error", stagedExit?:{portableRecord:string, cleanupAfter:string}, message?:string}|null} */ (
      null
    ),
  );

  const state = dnsPublicationUnavailable
    ? {
        status: "unbound",
        message:
          "Hosted SPF publication requires automated DNS publication, which is unavailable in this deployment flavour.",
      }
    : loaded.status === "ready"
      ? loaded.data
      : { status: loaded.status, message: loaded.detail };

  const retry = () => {
    setPreviewState(null);
    setPublication(null);
    setExitState(null);
    loaded.retry();
  };

  const domainPreview = previewState?.domain === normalizedDomain ? previewState : null;
  const domainPublication = publication?.domain === normalizedDomain ? publication : null;
  const domainExit = exitState?.domain === normalizedDomain ? exitState : null;
  const pageData = state.status === "ready" ? state.data : null;
  const effectiveStagedExit = validHostedSpfStagedExit(domainExit?.stagedExit)
    ? domainExit.stagedExit
    : validHostedSpfStagedExit(pageData?.stagedExit)
      ? pageData.stagedExit
      : null;
  const canRequestPublication =
    pageData !== null &&
    (pageData.state === "absent" || pageData.activeRevisionId === null) &&
    effectiveStagedExit === null;
  const previewBusy = domainPreview?.status === "loading";
  const publishBusy = domainPublication?.status === "loading";
  const exitBusy = domainExit?.status === "loading";

  async function requestPreview() {
    setPublication(null);
    setPreviewState({ domain: normalizedDomain, status: "loading" });
    try {
      const response = await request(hostedSpfHref(normalizedDomain), {
        method: "PUT",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ automatic: true, preview: true }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.status !== "ok") {
        throw new Error(
          body?.error?.message ??
            "Could not preview the hosted record. Check that the current SPF policy has a single valid record, eligible ranges, and a terminal all.",
        );
      }
      if (!validHostedSpfPreview(body.data?.preview, normalizedDomain)) {
        throw new Error("Hosted SPF preview response was invalid.");
      }
      setPreviewState({
        domain: normalizedDomain,
        status: "ready",
        preview: body.data.preview,
      });
    } catch (error) {
      setPreviewState({
        domain: normalizedDomain,
        status: "error",
        message:
          error instanceof Error && error.message !== ""
            ? error.message
            : "Could not preview the hosted record. Check that the current SPF policy has a single valid record, eligible ranges, and a terminal all.",
      });
    }
  }

  async function confirmPublication(preview) {
    setPublication({ domain: normalizedDomain, status: "loading" });
    try {
      const response = await request(hostedSpfHref(normalizedDomain), {
        method: "PUT",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({
          automatic: true,
          operationId: ulid(),
          ...(typeof preview?.proposalDigest === "string"
            ? { expectedProposalDigest: preview.proposalDigest }
            : {}),
        }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.status !== "ok") {
        const message =
          response.status === 409
            ? "The domain SPF record or provider ranges changed after this preview. Prepare a fresh preview before publishing."
            : (body?.error?.message ??
              "Could not publish the hosted record. Check that the current SPF policy has eligible ranges and a terminal all.");
        throw new Error(message);
      }
      retry();
    } catch (error) {
      setPublication({
        domain: normalizedDomain,
        status: "error",
        message:
          error instanceof Error && error.message !== ""
            ? error.message
            : "Could not publish the hosted record. Check that the current SPF policy has eligible ranges and a terminal all.",
      });
    }
  }

  async function confirmStageExit() {
    setExitState({ domain: normalizedDomain, status: "loading" });
    try {
      const response = await request(hostedSpfHref(normalizedDomain), {
        method: "DELETE",
        headers: { accept: "application/json" },
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.status !== "ok" || !validHostedSpfStagedExit(body?.data)) {
        throw new Error(body?.error?.message ?? "Hosted SPF exit could not be staged right now.");
      }
      const stagedExit = {
        portableRecord: body.data.portableRecord,
        cleanupAfter: body.data.cleanupAfter,
      };
      setExitState({ domain: normalizedDomain, status: "ready", stagedExit });
      loaded.setData((current) =>
        current && current.state !== "absent" ? { ...current, stagedExit } : current,
      );
      announce(
        "Hosted SPF exit staged. Publish and verify the portable SPF record before removing the hosted target.",
      );
      return true;
    } catch (error) {
      setExitState({
        domain: normalizedDomain,
        status: "error",
        message:
          error instanceof Error && error.message !== ""
            ? error.message
            : "Hosted SPF exit could not be staged right now.",
      });
      return false;
    }
  }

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
      {canRequestPublication && domainPreview?.status !== "ready" && (
        <div className="grid gap-3">
          {domainPreview?.status === "error" ? (
            <p
              className={calloutClass({ tone: "fail", className: "text-sm text-fail" })}
              role="alert"
            >
              {domainPreview.message}
            </p>
          ) : null}
          <Button
            aria-busy={previewBusy}
            className="w-fit"
            disabled={previewBusy || publishBusy}
            type="button"
            onClick={() => void requestPreview()}
          >
            {previewBusy ? "Preparing preview…" : "Preview automatic hosted target"}
          </Button>
        </div>
      )}
      {canRequestPublication && domainPreview?.status === "ready" && (
        <HostedSpfPreviewPanel
          busy={publishBusy}
          error={domainPublication?.status === "error" ? domainPublication.message : null}
          onCancel={() => {
            setPreviewState(null);
            setPublication(null);
          }}
          onConfirm={() => void confirmPublication(domainPreview.preview)}
          onRefreshPreview={() => void requestPreview()}
          preview={domainPreview.preview}
        />
      )}
      <HostedSpfState
        domain={normalizedDomain}
        data={state.status === "ready" ? state.data : undefined}
        exitError={domainExit?.status === "error" ? domainExit.message : null}
        onRetry={retry}
        onStageExit={confirmStageExit}
        stagedExit={effectiveStagedExit}
        stagingExit={exitBusy}
        state={state}
      />
    </section>
  );
}

function HostedSpfPreviewPanel({ preview, busy, error, onCancel, onConfirm, onRefreshPreview }) {
  const lookupAfter = integerOrNull(preview.lookupCountAfter);
  const lookupBefore = integerOrNull(preview.lookupCountBefore);
  const voidLookups = integerOrNull(preview.voidLookupCount);
  const sourceCountValue = integerOrNull(preview.sourceCount);
  const packedBytes = integerOrNull(preview.packedLength);

  return (
    <section
      aria-labelledby="hosted-spf-preview-heading"
      className={calloutClass({ tone: "neutral", className: "grid min-w-0 gap-4" })}
      data-hosted-spf-preview="ready"
    >
      <div className="grid gap-1">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Preview only
        </p>
        <h2 className="text-base font-semibold text-ink" id="hosted-spf-preview-heading">
          Review hosted SPF change before publishing
        </h2>
        <p className="text-sm text-ink-soft">
          Nothing has been published yet. Confirming writes only the hosted TXT record (300s TTL)
          and waits for authoritative and recursive read-back. Your domain&apos;s own DNS record is
          never changed automatically.
        </p>
      </div>
      <div className="grid gap-1">
        <h3 className="text-xs font-medium tracking-label text-ink-muted uppercase">
          Hosted target
        </h3>
        <p className="break-all font-mono text-sm text-ink" data-hosted-spf-preview-target>
          {preview.targetName}
        </p>
      </div>
      <div className="grid gap-1">
        <h3 className="text-xs font-medium tracking-label text-ink-muted uppercase">
          Hosted TXT value to publish
        </h3>
        <pre
          className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-sm text-ink"
          data-hosted-spf-preview-txt
        >
          {preview.txtValue}
        </pre>
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="grid gap-1">
          <h3 className="text-xs font-medium tracking-label text-ink-muted uppercase">
            Current customer SPF
          </h3>
          <pre
            className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-sm text-ink"
            data-hosted-spf-preview-before
          >
            {preview.parentSpfBefore}
          </pre>
        </div>
        <div className="grid gap-1">
          <h3 className="text-xs font-medium tracking-label text-ink-muted uppercase">
            Proposed customer SPF after hosted include
          </h3>
          <pre
            className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-sm text-ink"
            data-hosted-spf-preview-after
          >
            {preview.parentSpfAfter}
          </pre>
        </div>
      </div>
      <dl className="grid min-w-0 gap-3 text-sm sm:grid-cols-3">
        <ProjectionMetric
          label="Lookup budget"
          value={
            lookupAfter !== null && lookupBefore !== null
              ? `${lookupBefore} to ${lookupAfter} of ${LOOKUP_LIMIT}${voidLookups !== null ? ` (void ${voidLookups}/2)` : ""}`
              : "Dynamic terms retained"
          }
        />
        <ProjectionMetric
          label="Source ranges"
          value={sourceCountValue === null ? "Unavailable" : sourceCountValue}
        />
        <ProjectionMetric
          label="Packed length"
          value={packedBytes === null ? "Unavailable" : `${packedBytes} bytes`}
        />
      </dl>
      {error ? (
        <p className="text-sm text-fail" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} intent="outline" type="button" onClick={onCancel}>
          Cancel
        </Button>
        {error ? (
          <Button disabled={busy} intent="outline" type="button" onClick={onRefreshPreview}>
            Refresh preview
          </Button>
        ) : null}
        <Button aria-busy={busy} disabled={busy} type="button" onClick={onConfirm}>
          {busy ? "Publishing hosted target…" : "Confirm and publish hosted target"}
        </Button>
      </div>
    </section>
  );
}

export function HostedSpfState({
  domain,
  data,
  onRetry = undefined,
  state = undefined,
  stagedExit = undefined,
  onStageExit = undefined,
  stagingExit = false,
  exitError = null,
}) {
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
  return (
    <ConfiguredHostedSpf
      data={data}
      domain={domain}
      exitError={exitError}
      onStageExit={onStageExit}
      stagedExit={stagedExit}
      stagingExit={stagingExit}
    />
  );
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

function ConfiguredHostedSpf({
  data,
  domain,
  stagedExit = undefined,
  onStageExit = undefined,
  stagingExit = false,
  exitError = null,
}) {
  const [exitConfirmOpen, setExitConfirmOpen] = useState(false);
  const status = data.status;
  const lookupAfter = integerOrNull(data.lookupCountAfter);
  const lookupBand = lookupBandFor(lookupAfter);
  const target = hostedTarget(data);
  const activeValue = textOrNull(data.txtValue ?? data.activeValue);
  const parentValue = textOrNull(data.parentSpfAfter);
  const budgetAttribute = lookupAfter === null ? "unavailable" : `${lookupAfter}/${LOOKUP_LIMIT}`;
  const statusHeading = hostedSpfStatusHeading(status);
  const effectiveStagedExit = validHostedSpfStagedExit(stagedExit)
    ? stagedExit
    : validHostedSpfStagedExit(data.stagedExit)
      ? data.stagedExit
      : null;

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

      {effectiveStagedExit !== null ? (
        <section
          aria-labelledby="hosted-spf-exit-heading"
          className={calloutClass({ tone: "neutral", className: "grid min-w-0 gap-4" })}
          data-hosted-spf-exit="staged"
        >
          <div className="grid gap-1">
            <h2 className="text-base font-semibold text-ink" id="hosted-spf-exit-heading">
              Staged exit
            </h2>
            <p className="text-sm text-ink-soft">
              Hosted SPF edits and automatic refreshes are frozen. Publish the standalone portable
              SPF record below in your DNS zone to replace the hosted include, and verify it before
              removing the hosted target.
            </p>
          </div>
          <RecordValue
            label="Portable SPF record"
            value={effectiveStagedExit.portableRecord}
            unavailable="Not available"
          />
          <dl className="grid min-w-0 gap-3 text-sm">
            <div>
              <dt className="text-xs text-ink-muted">Earliest hosted target cleanup</dt>
              <dd className="mt-1 font-mono text-sm text-ink" data-hosted-spf-cleanup-after>
                <Timestamp value={effectiveStagedExit.cleanupAfter} />
              </dd>
            </div>
          </dl>
          <p className="text-xs text-ink-muted">
            The hosted target remains unchanged through the 30-day grace period until this cleanup
            date.
          </p>
        </section>
      ) : data.activeRevisionId !== null ? (
        <section
          aria-labelledby="hosted-spf-exit-heading"
          className="grid min-w-0 gap-3 border-y border-border bg-surface px-6 py-4"
          data-hosted-spf-exit="available"
        >
          <div className="grid gap-1">
            <h2 className="text-base font-semibold text-ink" id="hosted-spf-exit-heading">
              Staged exit
            </h2>
            <p className="text-sm text-ink-soft">
              Generate a standalone portable SPF record from the active snapshot and freeze Hosted
              SPF edits for a 30-day grace period before cleanup.
            </p>
          </div>
          {exitError && !exitConfirmOpen ? (
            <p className="text-sm text-fail" role="alert">
              {exitError}
            </p>
          ) : null}
          <Button
            className="w-fit"
            disabled={stagingExit}
            intent="outline"
            type="button"
            onClick={(event) => {
              event.currentTarget.focus();
              setExitConfirmOpen(true);
            }}
          >
            Stage hosted SPF exit
          </Button>
          {exitConfirmOpen ? (
            <AlertDialog
              busy={stagingExit}
              critical
              describedBy="hosted-spf-exit-confirm-description"
              labelledBy="hosted-spf-exit-confirm-heading"
              onClose={() => setExitConfirmOpen(false)}
            >
              <div className="grid gap-4 p-5">
                <h3
                  className="text-base font-semibold text-ink"
                  id="hosted-spf-exit-confirm-heading"
                >
                  Stage hosted SPF exit?
                </h3>
                <p className="text-sm text-ink-soft" id="hosted-spf-exit-confirm-description">
                  This creates a standalone portable SPF record for {domain} and freezes Hosted SPF
                  edits for 30 days. The hosted target stays unchanged until the cleanup date so you
                  can publish and verify the portable record first.
                </p>
                {exitError ? (
                  <p className="text-sm text-fail" role="alert">
                    {exitError}
                  </p>
                ) : null}
                <div className="flex flex-wrap justify-end gap-2">
                  <Button
                    data-dialog-initial-focus
                    disabled={stagingExit}
                    intent="outline"
                    type="button"
                    onClick={(event) => closeAlertDialog(event, () => setExitConfirmOpen(false))}
                  >
                    Cancel
                  </Button>
                  <Button
                    aria-busy={stagingExit}
                    disabled={stagingExit}
                    intent="destructive"
                    type="button"
                    onClick={async () => {
                      if (typeof onStageExit !== "function") return;
                      const succeeded = await onStageExit();
                      if (succeeded) setExitConfirmOpen(false);
                    }}
                  >
                    {stagingExit ? "Staging exit…" : "Confirm staged exit"}
                  </Button>
                </div>
              </div>
            </AlertDialog>
          ) : null}
        </section>
      ) : null}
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
          <CopyButton key={value} name={label} value={value} />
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
  if (
    value.stagedExit !== undefined &&
    value.stagedExit !== null &&
    !validHostedSpfStagedExit(value.stagedExit)
  ) {
    return false;
  }
  return SPF_VIEW_STATES.includes(value.status) && hostedTarget(value) !== null;
}

export function validHostedSpfPreview(value, expectedDomain = undefined) {
  if (value === null || typeof value !== "object" || typeof value.policyDomain !== "string") {
    return false;
  }
  if (
    expectedDomain !== undefined &&
    normalizeDomain(value.policyDomain) !== normalizeDomain(expectedDomain)
  ) {
    return false;
  }
  return (
    textOrNull(value.targetName) !== null &&
    textOrNull(value.txtValue) !== null &&
    textOrNull(value.parentSpfBefore) !== null &&
    textOrNull(value.parentSpfAfter) !== null
  );
}

export function validHostedSpfStagedExit(value) {
  return (
    value !== null &&
    value !== undefined &&
    typeof value === "object" &&
    textOrNull(value.portableRecord) !== null &&
    textOrNull(value.cleanupAfter) !== null
  );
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
