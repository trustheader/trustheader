import { Button, StatusWord } from "@m7kni/ui";
import { CopyIcon } from "@phosphor-icons/react";
import { useEffect, useId, useRef, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { isCapabilityUnavailable, useInstanceCapabilities } from "./instance-capabilities.jsx";
import { Timestamp } from "./presentation.jsx";
import { calloutClass } from "./shell-primitives.jsx";
import { SurfaceState, useSurface } from "./surface-shared.jsx";

export function managedRecordsPath(domain) {
  return `/api/v1/managed-records?policyDomain=${encodeURIComponent(domain)}`;
}

export default function DomainManagedRecordsPage({ domain }) {
  const capabilities = useInstanceCapabilities();
  const dnsPublicationUnavailable = isCapabilityUnavailable(capabilities, "dns_publication");
  const [reload, setReload] = useState(0);
  const [restoringKey, setRestoringKey] = useState(null);
  const [restoreError, setRestoreError] = useState(null);
  const [restoreStatus, setRestoreStatus] = useState("idle");
  const [confirmationRecord, setConfirmationRecord] = useState(null);
  const restoreStatusRef = useRef(null);
  const restoreTriggerRef = useRef(null);
  const restoreOperations = useRef(new Map());
  const state = useSurface(
    typeof domain === "string" ? `${managedRecordsPath(domain)}#request-${reload}` : null,
  );
  const data = state.status === "ready" ? managedRecordsState(state.data) : null;

  async function restore(record) {
    setRestoringKey(record.recordKey);
    setRestoreError(null);
    setRestoreStatus("restoring");
    const operationId = restoreOperations.current.get(record.recordKey) ?? crypto.randomUUID();
    restoreOperations.current.set(record.recordKey, operationId);
    try {
      const response = await defaultFetch(
        `/api/v1/managed-records/${encodeURIComponent(record.recordKey)}/restore?policyDomain=${encodeURIComponent(domain)}`,
        {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({
            confirm: true,
            expectedCurrentValues: record.current.values,
            operationId,
          }),
        },
      );
      const body = await response.json();
      if (!response.ok || body?.status !== "ok") {
        throw new Error(body?.error?.message ?? `The restore failed with ${response.status}.`);
      }
      restoreOperations.current.delete(record.recordKey);
      setRestoreStatus("restored");
      setReload((value) => value + 1);
    } catch (error) {
      setRestoreError(error instanceof Error ? error.message : "The record could not be restored.");
      setRestoreStatus("failed");
    } finally {
      setRestoringKey(null);
    }
  }

  function closeConfirmation() {
    setConfirmationRecord(null);
    const trigger = restoreTriggerRef.current;
    queueMicrotask(() => trigger?.focus());
  }

  function requestRestore(record, trigger) {
    restoreTriggerRef.current = trigger;
    setRestoreStatus("idle");
    setConfirmationRecord(record);
  }

  async function confirmRestore() {
    const record = confirmationRecord;
    if (record === null) return;
    setConfirmationRecord(null);
    await restore(record);
    restoreStatusRef.current?.focus();
  }

  return (
    <section
      aria-labelledby="managed-records-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="domain-managed-records"
      data-v2-editor="domain-managed-records"
    >
      <header className="border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          DNS drift recovery
        </p>
        <h1 className="mt-1 text-lg font-semibold" id="managed-records-heading">
          Managed records for {domain}
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          The latest comparison shows the previous verified and current observed values. Restoration
          is only offered when this service owns the record and the last verified value is
          unambiguous.
        </p>
        {dnsPublicationUnavailable ? (
          <p className="mt-2 text-sm text-ink-soft" data-capability-unavailable="dns_publication">
            Automated DNS restoration is unavailable in this deployment flavour. Snapshot drift
            history remains read-only.
          </p>
        ) : null}
      </header>
      <p
        aria-live="polite"
        className="sr-only"
        data-restore-status={restoreStatus}
        ref={restoreStatusRef}
        role="status"
        tabIndex={-1}
      >
        {restoreStatus === "idle"
          ? "No restore is in progress."
          : restoreStatus === "restoring"
            ? "Restoring the verified value."
            : restoreStatus === "restored"
              ? "The verified value was restored. Refreshing managed record history."
              : "The verified value could not be restored."}
      </p>
      {state.status !== "ready" ? (
        <SurfaceState state={state} />
      ) : data === null || data.policyDomain !== domain ? (
        <section className={calloutClass({ tone: "fail" })} role="alert">
          <h3 className="text-sm font-semibold">Managed record history could not be read</h3>
          <p className="mt-1 text-sm text-ink-soft">
            The tenant-scoped drift response was invalid.
          </p>
        </section>
      ) : (
        <>
          <ManagedRecordDrift
            domain={domain}
            records={data.records}
            onRestore={requestRestore}
            restoringKey={restoringKey}
            confirmationRecord={confirmationRecord}
            onCancelRestore={closeConfirmation}
            onConfirmRestore={confirmRestore}
          />
          {data.history === undefined ? null : <ManagedRecordHistory history={data.history} />}
        </>
      )}
      {restoreError === null ? null : (
        <section className={calloutClass({ tone: "fail" })} role="alert">
          <h3 className="text-sm font-semibold">The verified value was not restored</h3>
          <p className="mt-1 text-sm text-ink-soft">{restoreError}</p>
        </section>
      )}
    </section>
  );
}

export function ManagedRecordDrift({
  domain,
  records,
  onRestore,
  restoringKey,
  confirmationRecord = null,
  onCancelRestore = () => {},
  onConfirmRestore = () => {},
}) {
  if (records.length === 0) {
    return (
      <section className={calloutClass()} role="status">
        <h3 className="text-sm font-semibold">No record drift found</h3>
        <p className="mt-1 text-sm text-ink-soft">
          The two latest DNS snapshots for {domain} do not contain changed records.
        </p>
      </section>
    );
  }
  return (
    <div
      className="grid min-w-0 gap-6"
      role="region"
      aria-label={`Changed DNS records for ${domain}`}
    >
      {records.map((record) => (
        <section
          className="grid min-w-0 gap-4 border-y border-border bg-surface px-6 py-4"
          key={record.recordKey}
          data-record-key={record.recordKey}
          data-management={record.management}
        >
          <h3 className="text-sm font-semibold">{record.recordName}</h3>
          <p className="text-sm text-ink-soft">
            <code>{record.recordType}</code> / {record.recordKind} /{" "}
            <span data-v2-status-word="management">
              {record.management === "managed" ? "Managed by this service" : "Unmanaged"}
            </span>
          </p>
          <RecordComparison previous={record.previous} current={record.current} />
          {record.management === "managed" && record.restore.available ? (
            <div className="grid gap-2 border-t border-border pt-4">
              <p className="text-sm text-ink-soft">
                <strong>Confirm that the current observed value is still shown</strong>
              </p>
              <Button
                className="min-h-0 w-fit"
                size="sm"
                disabled={restoringKey !== null}
                onClick={(event) => onRestore(record, event.currentTarget)}
                aria-busy={restoringKey === record.recordKey}
              >
                {restoringKey === record.recordKey
                  ? "Restoring verified value…"
                  : "Restore known-good value"}
              </Button>
            </div>
          ) : null}
        </section>
      ))}
      {confirmationRecord === null ? null : (
        <RestoreConfirmation
          record={confirmationRecord}
          onCancel={onCancelRestore}
          onConfirm={onConfirmRestore}
          busy={restoringKey !== null}
        />
      )}
    </div>
  );
}

export function ManagedRecordHistory({ history }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="grid min-w-0 gap-3">
      <h2 className="text-base font-semibold" id={headingId}>
        Earlier DNS record changes
      </h2>
      <p className="text-sm text-ink-soft">
        Read-only history from recent stored DNS snapshots, newest first. The times show when the
        records were observed, not when they changed.
      </p>
      {history.length === 0 ? (
        <p className="text-sm text-ink-soft">No earlier changes found in these snapshots.</p>
      ) : (
        <ol className="grid min-w-0 list-decimal gap-4 ps-6">
          {history.map((interval) => (
            <li className="min-w-0 space-y-4" key={interval.snapshotId}>
              {interval.records.map((record) => (
                <section
                  className="grid min-w-0 gap-3 border-y border-border bg-surface px-6 py-4"
                  key={record.recordKey}
                >
                  <h3 className="text-sm font-semibold">{record.recordName}</h3>
                  <p className="text-sm text-ink-soft">
                    <code>{record.recordType}</code> / {record.recordKind}
                  </p>
                  <RecordComparison
                    previous={record.previous}
                    current={record.current}
                    historical
                  />
                </section>
              ))}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function RestoreConfirmation({ record, onCancel, onConfirm, busy }) {
  const ownerRef = useRef(null);
  useEffect(() => {
    const owner = ownerRef.current;
    owner?.showModal();
    owner?.querySelector("[data-dialog-initial-focus]")?.focus();
    return () => {
      if (owner?.open) owner.close();
    };
  }, []);
  return (
    <dialog
      aria-describedby="managed-record-restore-consequence"
      aria-labelledby="managed-record-restore-heading"
      aria-modal="true"
      className="m-auto w-[calc(100%_-_2rem)] max-w-lg border border-strong bg-raised p-5 text-ink shadow-sm backdrop:bg-inverse/20"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
      ref={ownerRef}
      role="alertdialog"
      tabIndex={-1}
    >
      <div className="grid gap-4">
        <h3 className="text-base font-semibold" id="managed-record-restore-heading">
          Restore the previous verified value?
        </h3>
        <p className="text-sm text-ink-soft" id="managed-record-restore-consequence">
          This writes the previous verified value for {record.recordName}. Confirm that the current
          observed value shown in this diff is still current before restoring it.
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            className="min-h-0"
            size="sm"
            variant="outline"
            type="button"
            onClick={onCancel}
            data-dialog-initial-focus
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            className="min-h-0"
            size="sm"
            variant="destructive"
            type="button"
            onClick={onConfirm}
            disabled={busy}
          >
            Confirm restore
          </Button>
        </div>
      </div>
    </dialog>
  );
}

function RecordComparison({ previous, current, historical = false }) {
  const comparable = previous.state !== "unresolved" && current.state !== "unresolved";
  return (
    <div className="grid min-w-0 gap-3">
      <p className="text-xs text-ink-soft">
        {comparable
          ? historical
            ? "− Earlier only · + Later only"
            : "− Previous only · + Current only"
          : "The two observations cannot be compared because a DNS answer was unresolved."}
      </p>
      <div className="grid min-w-0 gap-5 lg:grid-cols-2">
        <RecordValue
          title={historical ? "Earlier observed value" : "Previous verified value"}
          observation={previous}
          otherValues={comparable ? new Set(current.values) : null}
          difference="removed"
        />
        <RecordValue
          title={historical ? "Later observed value" : "Current observed value"}
          observation={current}
          otherValues={comparable ? new Set(previous.values) : null}
          difference="added"
        />
      </div>
    </div>
  );
}

function RecordValue({ title, observation, otherValues, difference }) {
  const copyable = observation.state === "present";
  const changes = (value) => otherValues !== null && !otherValues.has(value);
  const values = [...observation.values].sort(
    (left, right) =>
      Number(changes(left)) - Number(changes(right)) || (left < right ? -1 : Number(left > right)),
  );
  return (
    <section className="min-w-0" aria-label={title}>
      <h4 className="text-sm font-semibold">{title}</h4>
      <p className="mt-1 text-xs text-ink-muted">
        <span className="font-semibold" data-observation-state={observation.state}>
          {observation.state === "unresolved" ? (
            <StatusWord status="info" label="Skipped" note="Unresolved" />
          ) : (
            observation.state
          )}
        </span>{" "}
        at <Timestamp value={observation.observedAt} />
      </p>
      {values.length === 0 ? (
        <p>{observation.state === "unresolved" ? "Value unavailable." : "No value observed."}</p>
      ) : (
        <ul className="mt-3 grid gap-1">
          {values.map((value) => {
            const changed = changes(value);
            const added = difference === "added";
            const tint = !changed ? "" : added ? "bg-ok/10" : "bg-fail/10";
            return (
              <li
                className={`grid min-w-0 grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-2 border-t border-border px-2 py-2 ${tint}`}
                key={value}
              >
                <span aria-hidden="true" className="font-mono text-sm font-semibold">
                  {changed ? (added ? "+" : "−") : ""}
                </span>
                <div className="min-w-0">
                  {changed ? (
                    <span className="sr-only">{added ? "Added: " : "Removed: "}</span>
                  ) : null}
                  <code
                    className="block whitespace-pre-wrap text-xs [overflow-wrap:anywhere]"
                    {...(copyable ? { "data-copy-value": value } : {})}
                  >
                    {value}
                  </code>
                </div>
                {copyable ? <CopyValueButton label={title.toLowerCase()} value={value} /> : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function CopyValueButton({ label, value }) {
  const [state, setState] = useState("idle");
  const statusId = useId();
  async function copy() {
    try {
      if (typeof globalThis.navigator?.clipboard?.writeText !== "function") {
        throw new Error("Clipboard access is unavailable.");
      }
      await globalThis.navigator.clipboard.writeText(value);
      setState("success");
    } catch {
      setState("failure");
    }
  }
  return (
    <div className="contents">
      <Button
        size="icon-sm"
        variant="outline"
        type="button"
        aria-describedby={statusId}
        aria-label={`Copy ${label}: ${value}`}
        title={`Copy ${label}`}
        onClick={() => void copy()}
      >
        <CopyIcon aria-hidden="true" size={14} />
      </Button>
      <span
        className={state === "idle" ? "sr-only" : "col-start-2 col-end-4 text-xs text-ink-muted"}
        id={statusId}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {state === "success"
          ? "Copied exactly."
          : state === "failure"
            ? "Copy failed. Select and copy the value manually."
            : "Copies this exact value."}
      </span>
    </div>
  );
}

export function managedRecordsState(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof value.policyDomain !== "string" ||
    !Array.isArray(value.records) ||
    !value.records.every(isManagedRecord) ||
    (value.history !== undefined &&
      (!Array.isArray(value.history) || !value.history.every(isHistoryInterval)))
  ) {
    return null;
  }
  return value;
}

function isHistoryInterval(interval) {
  return (
    interval !== null &&
    typeof interval === "object" &&
    typeof interval.snapshotId === "string" &&
    Array.isArray(interval.records) &&
    interval.records.length > 0 &&
    interval.records.every(isRecordObservationPair)
  );
}

function isRecordObservationPair(record) {
  return (
    record !== null &&
    typeof record === "object" &&
    typeof record.recordKey === "string" &&
    typeof record.recordKind === "string" &&
    typeof record.recordName === "string" &&
    typeof record.recordType === "string" &&
    isObservation(record.previous) &&
    isObservation(record.current)
  );
}

function isManagedRecord(record) {
  return (
    isRecordObservationPair(record) &&
    ["managed", "unmanaged"].includes(record.management) &&
    record.restore !== null &&
    typeof record.restore === "object" &&
    typeof record.restore.available === "boolean" &&
    (record.restore.value === null || typeof record.restore.value === "string") &&
    (record.management === "managed" || record.restore.available === false)
  );
}

function isObservation(observation) {
  return (
    observation !== null &&
    typeof observation === "object" &&
    ["present", "absent", "unresolved"].includes(observation.state) &&
    Array.isArray(observation.values) &&
    observation.values.every((value) => typeof value === "string") &&
    typeof observation.observedAt === "string" &&
    !Number.isNaN(new Date(observation.observedAt).valueOf())
  );
}
