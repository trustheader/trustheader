import { ulid } from "ulid";

import { prepareTenantScoped } from "../data/tenant";

export type ManagedRecordState = "present" | "absent" | "unresolved";

export interface ManagedRecordComparisonRecord {
  readonly recordKind: string;
  readonly recordName: string;
  readonly recordType: string;
  readonly previousState: ManagedRecordState;
  readonly previousValues: readonly string[];
  readonly currentState: ManagedRecordState;
  readonly currentValues: readonly string[];
}

export interface ManagedRecordComparison {
  readonly tenantId: string;
  readonly domain: string;
  readonly previousObservedAt: string;
  readonly currentObservedAt: string;
  readonly records: readonly ManagedRecordComparisonRecord[];
}

export interface ManagedRecordRestoreLedgerEntry {
  readonly tenantId: string;
  readonly domain: string;
  readonly recordName: string;
  readonly recordType: string;
  readonly previousValue: string | null;
  readonly newValue: string;
  readonly actor: string;
  readonly at: string;
}

export interface ManagedRecordRepository {
  loadComparison(tenantId: string, domain: string): Promise<ManagedRecordComparison | null>;
  appendRestore(entry: ManagedRecordRestoreLedgerEntry): Promise<void>;
}

export interface ManagedRecordPublisher {
  readonly recordKind: string;
  readonly owns?: (record: ManagedRecordComparisonRecord) => boolean;
  restore(input: {
    readonly tenantId: string;
    readonly domain: string;
    readonly recordName: string;
    readonly recordType: string;
    readonly previousValue: string;
    readonly currentValue: string | null;
  }): Promise<{ readonly status: "restored" }>;
}

export interface ManagedRecordDriftRow {
  readonly recordKey: string;
  readonly recordKind: string;
  readonly recordName: string;
  readonly recordType: string;
  readonly management: "managed" | "unmanaged";
  readonly previous: {
    readonly state: ManagedRecordState;
    readonly values: readonly string[];
    readonly observedAt: string;
  };
  readonly current: {
    readonly state: ManagedRecordState;
    readonly values: readonly string[];
    readonly observedAt: string;
  };
  readonly restore: { readonly available: boolean; readonly value: string | null };
}

export interface ManagedRecordService {
  list(tenantId: string, domain: string): Promise<readonly ManagedRecordDriftRow[]>;
  restore(input: {
    readonly tenantId: string;
    readonly domain: string;
    readonly recordKey: string;
    readonly expectedCurrentValues: readonly string[];
    readonly actor: string;
    readonly at: string;
  }): Promise<{ readonly status: "restored"; readonly restoredValue: string }>;
}

export function createManagedRecordService(
  repository: ManagedRecordRepository,
  publishers: readonly ManagedRecordPublisher[],
): ManagedRecordService {
  return {
    async list(tenantId, domain) {
      const comparison = await repository.loadComparison(tenantId, domain);
      if (comparison === null) return [];
      assertComparisonScope(comparison, tenantId, domain);
      return comparison.records.map((record) => projectRecord(record, comparison, publishers));
    },

    async restore(input) {
      const comparison = await repository.loadComparison(input.tenantId, input.domain);
      if (comparison === null) throw new ManagedRecordNotFoundError();
      assertComparisonScope(comparison, input.tenantId, input.domain);
      const record = comparison.records.find(
        (candidate) => managedRecordKey(candidate) === input.recordKey,
      );
      if (record === undefined) throw new ManagedRecordNotFoundError();
      const publisher = publisherFor(record, publishers);
      if (publisher === undefined) throw new ManagedRecordValidationError("Record is not managed");
      if (!sameValues(record.currentValues, input.expectedCurrentValues)) {
        throw new ManagedRecordValidationError("Record changed since confirmation");
      }
      if (!isRestoreEligible(record)) {
        throw new ManagedRecordValidationError("Record has no unambiguous known-good value");
      }
      const previousValue = record.previousValues[0];
      if (previousValue === undefined) {
        throw new ManagedRecordValidationError("Record has no known-good value");
      }
      const currentValue = record.currentValues[0] ?? null;
      const result = await publisher.restore({
        tenantId: input.tenantId,
        domain: input.domain,
        recordName: record.recordName,
        recordType: record.recordType,
        previousValue,
        currentValue,
      });
      if (result.status !== "restored") {
        throw new Error("Managed record publisher did not confirm restoration");
      }
      await repository.appendRestore({
        tenantId: input.tenantId,
        domain: input.domain,
        recordName: record.recordName,
        recordType: record.recordType,
        previousValue: currentValue,
        newValue: previousValue,
        actor: input.actor,
        at: input.at,
      });
      return { status: "restored", restoredValue: previousValue };
    },
  };
}

export class ManagedRecordNotFoundError extends Error {}
export class ManagedRecordValidationError extends Error {}

function projectRecord(
  record: ManagedRecordComparisonRecord,
  comparison: ManagedRecordComparison,
  publishers: readonly ManagedRecordPublisher[],
): ManagedRecordDriftRow {
  const publisher = publisherFor(record, publishers);
  return {
    recordKey: managedRecordKey(record),
    recordKind: record.recordKind,
    recordName: record.recordName,
    recordType: record.recordType,
    management: publisher === undefined ? "unmanaged" : "managed",
    previous: {
      state: record.previousState,
      values: record.previousValues,
      observedAt: comparison.previousObservedAt,
    },
    current: {
      state: record.currentState,
      values: record.currentValues,
      observedAt: comparison.currentObservedAt,
    },
    restore: {
      available: publisher !== undefined && isRestoreEligible(record),
      value: record.previousValues[0] ?? null,
    },
  };
}

function publisherFor(
  record: ManagedRecordComparisonRecord,
  publishers: readonly ManagedRecordPublisher[],
): ManagedRecordPublisher | undefined {
  return publishers.find(
    (publisher) => publisher.recordKind === record.recordKind && (publisher.owns?.(record) ?? true),
  );
}

function isRestoreEligible(record: ManagedRecordComparisonRecord): boolean {
  return (
    record.previousState === "present" &&
    record.previousValues.length === 1 &&
    record.currentState !== "unresolved" &&
    record.currentValues.length <= 1
  );
}

function managedRecordKey(record: ManagedRecordComparisonRecord): string {
  return `${record.recordKind}:${record.recordType}:${record.recordName}`;
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function assertComparisonScope(
  comparison: ManagedRecordComparison,
  tenantId: string,
  domain: string,
): void {
  if (comparison.tenantId !== tenantId || comparison.domain !== domain) {
    throw new Error("Managed record comparison crossed its tenant or domain boundary");
  }
}

interface SnapshotHeaderRow {
  readonly id: string;
  readonly observed_at: string;
}

interface SnapshotRecordRow {
  readonly snapshot_id: string;
  readonly record_kind: string;
  readonly lookup_name: string;
  readonly record_type: string;
  readonly state: ManagedRecordState;
  readonly value: string | null;
  readonly answer_index: number;
}

export function createD1ManagedRecordRepository(database: D1Database): ManagedRecordRepository {
  return {
    async loadComparison(tenantId, domain) {
      const headerResult = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT id, observed_at
         FROM domain_dns_snapshot
         WHERE tenant_id = ? AND domain = ?
         ORDER BY observed_at DESC, id DESC
         LIMIT 2`,
        [domain],
      ).all();
      const headers = headerResult.results as unknown as SnapshotHeaderRow[];
      const current = headers[0];
      const previous = headers[1];
      if (current === undefined || previous === undefined) return null;
      const recordsResult = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT snapshot_id, record_kind, lookup_name, record_type, state, value, answer_index
         FROM domain_dns_snapshot_record
         WHERE tenant_id = ? AND snapshot_id IN (?, ?)
         ORDER BY record_kind, lookup_name, record_type, answer_index`,
        [current.id, previous.id],
      ).all();
      return {
        tenantId,
        domain,
        previousObservedAt: previous.observed_at,
        currentObservedAt: current.observed_at,
        records: changedRecords(
          recordsResult.results as unknown as SnapshotRecordRow[],
          previous.id,
          current.id,
        ),
      };
    },

    async appendRestore(entry) {
      const action = entry.previousValue === null ? "publish" : "update";
      await prepareTenantScoped(
        database,
        entry.tenantId,
        `INSERT INTO domain_change
           (tenant_id, change_id, domain, at, source, action, record_name, record_type,
            previous_value, new_value, actor)
         VALUES (?, ?, ?, ?, 'operator', ?, ?, ?, ?, ?, ?)`,
        [
          ulid(),
          entry.domain,
          entry.at,
          action,
          entry.recordName,
          entry.recordType,
          entry.previousValue,
          entry.newValue,
          entry.actor,
        ],
      ).run();
    },
  };
}

function changedRecords(
  rows: readonly SnapshotRecordRow[],
  previousId: string,
  currentId: string,
): readonly ManagedRecordComparisonRecord[] {
  const grouped = new Map<
    string,
    { previous: SnapshotRecordRow[]; current: SnapshotRecordRow[] }
  >();
  for (const row of rows) {
    const key = `${row.record_kind}\u0000${row.lookup_name}\u0000${row.record_type}`;
    const group = grouped.get(key) ?? { previous: [], current: [] };
    if (row.snapshot_id === previousId) group.previous.push(row);
    if (row.snapshot_id === currentId) group.current.push(row);
    grouped.set(key, group);
  }
  return [...grouped.values()].flatMap(({ previous, current }) => {
    const reference = current[0] ?? previous[0];
    if (reference === undefined) return [];
    const previousState = aggregateState(previous);
    const currentState = aggregateState(current);
    const previousValues = values(previous);
    const currentValues = values(current);
    if (previousState === currentState && sameValues(previousValues, currentValues)) return [];
    return [
      {
        recordKind: reference.record_kind,
        recordName: reference.lookup_name,
        recordType: reference.record_type,
        previousState,
        previousValues,
        currentState,
        currentValues,
      },
    ];
  });
}

function aggregateState(rows: readonly SnapshotRecordRow[]): ManagedRecordState {
  if (rows.length === 0) return "absent";
  if (rows.some((row) => row.state === "unresolved")) return "unresolved";
  return rows.some((row) => row.state === "present") ? "present" : "absent";
}

function values(rows: readonly SnapshotRecordRow[]): readonly string[] {
  return rows.flatMap((row) => (row.state === "present" && row.value !== null ? [row.value] : []));
}
