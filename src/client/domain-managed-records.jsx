import { useRef, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, EmptyState, ErrorState, Panel, StatusPill } from "./design-system.jsx";
import { Timestamp } from "./presentation.jsx";
import { SurfaceState, useSurface } from "./surface-shared.jsx";

export function managedRecordsPath(domain) {
  return `/api/v1/managed-records?policyDomain=${encodeURIComponent(domain)}`;
}

export default function DomainManagedRecordsPage({ domain }) {
  const [reload, setReload] = useState(0);
  const [restoringKey, setRestoringKey] = useState(null);
  const [restoreError, setRestoreError] = useState(null);
  const restoreOperations = useRef(new Map());
  const state = useSurface(
    typeof domain === "string" ? `${managedRecordsPath(domain)}#request-${reload}` : null,
  );
  const data = state.status === "ready" ? managedRecordsState(state.data) : null;

  async function restore(record) {
    if (
      !globalThis.confirm?.(
        `Restore ${record.recordName} to the previous verified value? Confirm that the current observed value is still shown.`,
      )
    ) {
      return;
    }
    setRestoringKey(record.recordKey);
    setRestoreError(null);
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
      setReload((value) => value + 1);
    } catch (error) {
      setRestoreError(error instanceof Error ? error.message : "The record could not be restored.");
    } finally {
      setRestoringKey(null);
    }
  }

  return (
    <section aria-label="Managed records and rollback" data-screen="domain-managed-records">
      <p className="eyebrow">DNS drift recovery</p>
      <h2>Managed records for {domain}</h2>
      <p>
        Changed records show the previous verified and current observed values. Restoration is only
        offered when this service owns the record and the last verified value is unambiguous.
      </p>
      {state.status !== "ready" ? (
        <SurfaceState state={state} />
      ) : data === null || data.policyDomain !== domain ? (
        <ErrorState title="Managed record history could not be read">
          The tenant-scoped drift response was invalid.
        </ErrorState>
      ) : (
        <ManagedRecordDrift
          domain={domain}
          records={data.records}
          onRestore={restore}
          restoringKey={restoringKey}
        />
      )}
      {restoreError === null ? null : (
        <ErrorState title="The verified value was not restored">{restoreError}</ErrorState>
      )}
    </section>
  );
}

export function ManagedRecordDrift({ domain, records, onRestore, restoringKey }) {
  if (records.length === 0) {
    return (
      <EmptyState title="No record drift found">
        <p>The two latest DNS snapshots for {domain} do not contain changed records.</p>
      </EmptyState>
    );
  }
  return (
    <div aria-label={`Changed DNS records for ${domain}`}>
      {records.map((record) => (
        <Panel
          key={record.recordKey}
          data-record-key={record.recordKey}
          data-management={record.management}
        >
          <h3>{record.recordName}</h3>
          <p>
            <code>{record.recordType}</code> · {record.recordKind} ·{" "}
            <StatusPill tone={record.management === "managed" ? "info" : "neutral"}>
              {record.management === "managed" ? "Managed" : "Unmanaged"}
            </StatusPill>
          </p>
          <div className="split-grid">
            <RecordValue title="Previous verified value" observation={record.previous} copyable />
            <RecordValue title="Current observed value" observation={record.current} />
          </div>
          {record.management === "managed" && record.restore.available ? (
            <div>
              <p>
                <strong>Confirm that the current observed value is still shown</strong>
              </p>
              <Button
                disabled={restoringKey !== null}
                onClick={() => onRestore(record)}
                aria-busy={restoringKey === record.recordKey}
              >
                {restoringKey === record.recordKey
                  ? "Restoring verified value…"
                  : "Restore known-good value"}
              </Button>
            </div>
          ) : null}
        </Panel>
      ))}
    </div>
  );
}

function RecordValue({ title, observation, copyable = false }) {
  return (
    <section aria-label={title}>
      <h4>{title}</h4>
      <p>
        <StatusPill tone={observation.state === "present" ? "success" : "warn"}>
          {observation.state}
        </StatusPill>{" "}
        at <Timestamp value={observation.observedAt} />
      </p>
      {observation.values.length === 0 ? (
        <p>No value observed.</p>
      ) : (
        observation.values.map((value) => (
          <code
            key={value}
            className="code-block"
            {...(copyable ? { "data-copy-value": value } : {})}
          >
            {value}
          </code>
        ))
      )}
    </section>
  );
}

export function managedRecordsState(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof value.policyDomain !== "string" ||
    !Array.isArray(value.records) ||
    !value.records.every(isManagedRecord)
  ) {
    return null;
  }
  return value;
}

function isManagedRecord(record) {
  return (
    record !== null &&
    typeof record === "object" &&
    typeof record.recordKey === "string" &&
    typeof record.recordKind === "string" &&
    typeof record.recordName === "string" &&
    typeof record.recordType === "string" &&
    ["managed", "unmanaged"].includes(record.management) &&
    isObservation(record.previous) &&
    isObservation(record.current) &&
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
