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
  readonly operationId: string;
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
  loadRecentComparisons(tenantId: string, domain: string): Promise<readonly SnapshotComparison[]>;
  reserveOperation(input: {
    readonly operationId: string;
    readonly tenantId: string;
    readonly name: string;
    readonly type: string;
    readonly expectedCurrent: readonly string[];
    readonly proposed: readonly string[];
  }): Promise<{
    readonly status: "reserved" | "already-verified" | "conflict";
    readonly firstAttemptAt: string;
  }>;
  appendRestore(entry: ManagedRecordRestoreLedgerEntry): Promise<"appended" | "already-appended">;
}

export interface ManagedRecordPublisher {
  /** The app composition root pins each publisher to exactly one tenant. */
  readonly tenantId: string;
  readonly recordKind: string;
  readonly owns?: (record: ManagedRecordComparisonRecord) => boolean;
  apply(input: {
    readonly operationId: string;
    readonly domain: string;
    readonly recordName: string;
    readonly recordType: string;
    readonly expectedCurrentValues: readonly string[];
    readonly proposedValues: readonly string[];
  }): Promise<{
    readonly status: "verified" | "already-verified";
    readonly observedValues: readonly string[];
  }>;
}

interface SnapshotComparison extends ManagedRecordComparison {
  readonly snapshotId: string;
}

interface RecordObservationPair {
  readonly recordKey: string;
  readonly recordKind: string;
  readonly recordName: string;
  readonly recordType: string;
  readonly previous: RecordObservation;
  readonly current: RecordObservation;
}

interface RecordObservation {
  readonly state: ManagedRecordState;
  readonly values: readonly string[];
  readonly observedAt: string;
}

interface ManagedRecordHistoryInterval {
  readonly snapshotId: string;
  readonly records: readonly RecordObservationPair[];
}

export interface ManagedRecordDriftRow extends RecordObservationPair {
  readonly management: "managed" | "unmanaged";
  readonly restore: { readonly available: boolean; readonly value: string | null };
}

export interface ManagedRecordService {
  list(tenantId: string, domain: string): Promise<readonly ManagedRecordDriftRow[]>;
  overview(
    tenantId: string,
    domain: string,
  ): Promise<{
    readonly records: readonly ManagedRecordDriftRow[];
    readonly history: readonly ManagedRecordHistoryInterval[];
  }>;
  restore(input: {
    readonly tenantId: string;
    readonly domain: string;
    readonly recordKey: string;
    readonly expectedCurrentValues: readonly string[];
    readonly actor: string;
    readonly at: string;
    readonly operationId: string;
  }): Promise<{ readonly status: "restored"; readonly restoredValue: string }>;
  apply(input: {
    readonly tenantId: string;
    readonly domain: string;
    readonly recordKey: string;
    readonly expectedCurrentValues: readonly string[];
    readonly proposedValues: readonly string[];
    readonly actor: string;
    readonly at: string;
    readonly operationId: string;
  }): Promise<{ readonly status: "verified"; readonly observedValues: readonly string[] }>;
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

    async overview(tenantId, domain) {
      const [latest, ...earlier] = await repository.loadRecentComparisons(tenantId, domain);
      if (latest === undefined) return { records: [], history: [] };
      assertComparisonScope(latest, tenantId, domain);
      return {
        records: latest.records.map((record) => projectRecord(record, latest, publishers)),
        history: earlier.flatMap((comparison) => {
          assertComparisonScope(comparison, tenantId, domain);
          return comparison.records.length === 0
            ? []
            : [
                {
                  snapshotId: comparison.snapshotId,
                  records: comparison.records.map((record) =>
                    projectObservations(record, comparison),
                  ),
                },
              ];
        }),
      };
    },

    async restore(input) {
      const comparison = await requiredComparison(repository, input.tenantId, input.domain);
      const record = requiredRecord(comparison, input.recordKey);
      if (!isRestoreEligible(record) || record.previousValues[0] === undefined) {
        throw new ManagedRecordValidationError("Record has no unambiguous known-good value");
      }
      const result = await applyExact(repository, publishers, {
        ...input,
        proposedValues: record.previousValues,
      });
      return { status: "restored", restoredValue: result.observedValues[0] ?? "" };
    },
    async apply(input) {
      return applyExact(repository, publishers, input);
    },
  };
}

export class ManagedRecordNotFoundError extends Error {}
export class ManagedRecordValidationError extends Error {}
export class ManagedRecordLedgerError extends Error {
  constructor(options?: ErrorOptions) {
    super("managed-record-ledger-failed", options);
  }
}

async function applyExact(
  repository: ManagedRecordRepository,
  publishers: readonly ManagedRecordPublisher[],
  input: {
    readonly tenantId: string;
    readonly domain: string;
    readonly recordKey: string;
    readonly expectedCurrentValues: readonly string[];
    readonly proposedValues: readonly string[];
    readonly actor: string;
    readonly at: string;
    readonly operationId: string;
  },
): Promise<{ readonly status: "verified"; readonly observedValues: readonly string[] }> {
  if (!validOperationId(input.operationId))
    throw new ManagedRecordValidationError("Managed record operation id is invalid");
  const comparison = await requiredComparison(repository, input.tenantId, input.domain);
  const record = requiredRecord(comparison, input.recordKey);
  const publisher = publisherFor(record, publishers, input.tenantId);
  if (publisher === undefined) throw new ManagedRecordValidationError("Record is not managed");
  if (!sameValues(record.currentValues, input.expectedCurrentValues))
    throw new ManagedRecordValidationError("Record changed since confirmation");
  if (!isRestoreEligible(record) || !sameValues(record.previousValues, input.proposedValues))
    throw new ManagedRecordValidationError("Proposed value is not the exact known-good value");
  const newValue = input.proposedValues[0];
  if (newValue === undefined) throw new ManagedRecordValidationError("Proposed value is empty");
  const reservation = await repository.reserveOperation({
    operationId: input.operationId,
    tenantId: input.tenantId,
    name: record.recordName,
    type: record.recordType,
    expectedCurrent: input.expectedCurrentValues,
    proposed: input.proposedValues,
  });
  if (reservation.status === "conflict")
    throw new ManagedRecordValidationError(
      "Managed record operation id conflicts with another request",
    );
  const canonicalInput = { ...input, at: reservation.firstAttemptAt };
  if (reservation.status === "already-verified") {
    await appendRestoreLedger(repository, canonicalInput, record, newValue);
    return { status: "verified", observedValues: [...input.proposedValues] };
  }
  const result = await publisher.apply({
    operationId: input.operationId,
    domain: input.domain,
    recordName: record.recordName,
    recordType: record.recordType,
    expectedCurrentValues: [...input.expectedCurrentValues],
    proposedValues: [...input.proposedValues],
  });
  if (
    !(["verified", "already-verified"] as string[]).includes(result.status) ||
    !sameValues(result.observedValues, input.proposedValues)
  )
    throw new Error(
      "Managed record publisher did not independently verify the exact proposed value",
    );
  await appendRestoreLedger(repository, canonicalInput, record, newValue);
  return { status: "verified", observedValues: [...result.observedValues] };
}

async function appendRestoreLedger(
  repository: ManagedRecordRepository,
  input: {
    readonly tenantId: string;
    readonly domain: string;
    readonly expectedCurrentValues: readonly string[];
    readonly actor: string;
    readonly at: string;
    readonly operationId: string;
  },
  record: ManagedRecordComparisonRecord,
  newValue: string,
): Promise<void> {
  try {
    await repository.appendRestore({
      operationId: input.operationId,
      tenantId: input.tenantId,
      domain: input.domain,
      recordName: record.recordName,
      recordType: record.recordType,
      previousValue: record.currentValues[0] ?? null,
      newValue,
      actor: input.actor,
      at: input.at,
    });
  } catch (error) {
    throw new ManagedRecordLedgerError({ cause: error });
  }
}

function projectRecord(
  record: ManagedRecordComparisonRecord,
  comparison: ManagedRecordComparison,
  publishers: readonly ManagedRecordPublisher[],
): ManagedRecordDriftRow {
  const publisher = publisherFor(record, publishers, comparison.tenantId);
  return {
    ...projectObservations(record, comparison),
    management: publisher === undefined ? "unmanaged" : "managed",
    restore: {
      available: publisher !== undefined && isRestoreEligible(record),
      value: record.previousValues[0] ?? null,
    },
  };
}

function projectObservations(
  record: ManagedRecordComparisonRecord,
  comparison: ManagedRecordComparison,
): RecordObservationPair {
  return {
    recordKey: managedRecordKey(record),
    recordKind: record.recordKind,
    recordName: record.recordName,
    recordType: record.recordType,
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
  };
}

function publisherFor(
  record: ManagedRecordComparisonRecord,
  publishers: readonly ManagedRecordPublisher[],
  tenantId: string,
): ManagedRecordPublisher | undefined {
  return publishers.find(
    (publisher) =>
      publisher.tenantId === tenantId &&
      publisher.recordKind === record.recordKind &&
      (publisher.owns?.(record) ?? true),
  );
}

function requiredRecord(
  comparison: ManagedRecordComparison,
  recordKey: string,
): ManagedRecordComparisonRecord {
  const record = comparison.records.find((candidate) => managedRecordKey(candidate) === recordKey);
  if (record === undefined) throw new ManagedRecordNotFoundError();
  return record;
}
async function requiredComparison(
  repository: ManagedRecordRepository,
  tenantId: string,
  domain: string,
): Promise<ManagedRecordComparison> {
  const comparison = await repository.loadComparison(tenantId, domain);
  if (comparison === null) throw new ManagedRecordNotFoundError();
  assertComparisonScope(comparison, tenantId, domain);
  return comparison;
}
function validOperationId(value: string): boolean {
  return (
    /^[0-9A-HJKMNP-TV-Z]{26}$/u.test(value) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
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

const RECENT_SNAPSHOT_LIMIT = 12;

async function loadComparisons(
  database: D1Database,
  tenantId: string,
  domain: string,
  limit: number,
): Promise<SnapshotComparison[]> {
  const headerResult = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT id, observed_at
     FROM domain_dns_snapshot
     WHERE tenant_id = ? AND domain = ?
     ORDER BY observed_at DESC, id DESC
     LIMIT ?`,
    [domain, limit],
  ).all();
  const headers = headerResult.results as SnapshotHeaderRow[];
  if (headers.length < 2) return [];
  const recordsResult = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT snapshot_id, record_kind, lookup_name, record_type, state, value, answer_index
     FROM domain_dns_snapshot_record
     WHERE tenant_id = ? AND snapshot_id IN (${headers.map(() => "?").join(", ")})
     ORDER BY record_kind, lookup_name, record_type, answer_index`,
    headers.map(({ id }) => id),
  ).all();
  const bySnapshot = new Map<string, SnapshotRecordRow[]>();
  for (const row of recordsResult.results as SnapshotRecordRow[]) {
    const rows = bySnapshot.get(row.snapshot_id) ?? [];
    rows.push(row);
    bySnapshot.set(row.snapshot_id, rows);
  }
  return headers.slice(0, -1).flatMap((current, index) => {
    const previous = headers[index + 1];
    if (previous === undefined) return [];
    return [
      {
        snapshotId: current.id,
        tenantId,
        domain,
        previousObservedAt: previous.observed_at,
        currentObservedAt: current.observed_at,
        records: changedRecords(
          bySnapshot.get(previous.id) ?? [],
          bySnapshot.get(current.id) ?? [],
          index > 0,
        ),
      },
    ];
  });
}

export function createD1ManagedRecordRepository(database: D1Database): ManagedRecordRepository {
  return {
    async loadComparison(tenantId, domain) {
      const [comparison] = await loadComparisons(database, tenantId, domain, 2);
      if (comparison === undefined) return null;
      const { snapshotId: _snapshotId, ...latest } = comparison;
      return latest;
    },

    loadRecentComparisons(tenantId, domain) {
      return loadComparisons(database, tenantId, domain, RECENT_SNAPSHOT_LIMIT);
    },

    async reserveOperation(input) {
      const expectedCurrent = [...input.expectedCurrent].map((value) => value.trim()).sort();
      const proposed = [...input.proposed].map((value) => value.trim()).sort();
      const fingerprint = await operationFingerprint(
        input.tenantId,
        input.name,
        input.type,
        expectedCurrent,
        proposed,
      );
      const attemptedAt = new Date().toISOString();
      await prepareTenantScoped(
        database,
        input.tenantId,
        `UPDATE dns_operation SET state = 'failed'
          WHERE tenant_id = ? AND name = ? AND record_type = ?
            AND operation_id <> ? AND state IN ('reserved','published')
            AND first_attempt_at <= ?`,
        [
          input.name,
          input.type,
          input.operationId,
          new Date(Date.now() - 10 * 60_000).toISOString(),
        ],
      ).run();
      await prepareTenantScoped(
        database,
        input.tenantId,
        `INSERT INTO dns_operation
         (tenant_id, operation_id, canonical_fingerprint, name, record_type,
          expected_current_json, proposed_json, first_attempt_at, state, attempts)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', 1 WHERE NOT EXISTS (SELECT 1 FROM dns_operation WHERE tenant_id = ? AND name = ? AND record_type = ? AND state IN ('reserved','published'))
         ON CONFLICT (tenant_id, operation_id) DO NOTHING`,
        [
          input.operationId,
          fingerprint,
          input.name,
          input.type,
          JSON.stringify(expectedCurrent),
          JSON.stringify(proposed),
          attemptedAt,
          input.tenantId,
          input.name,
          input.type,
        ],
      ).run();
      const row = (await prepareTenantScoped(
        database,
        input.tenantId,
        "SELECT canonical_fingerprint, state, first_attempt_at FROM dns_operation WHERE tenant_id = ? AND operation_id = ?",
        [input.operationId],
      ).first()) as {
        canonical_fingerprint?: unknown;
        state?: unknown;
        first_attempt_at?: unknown;
      } | null;
      if (!row || !["read-back-ok", "reserved", "published"].includes(String(row.state)))
        return { status: "conflict", firstAttemptAt: attemptedAt };
      const canonicalAt = row.first_attempt_at;
      if (typeof canonicalAt !== "string") {
        throw new Error("Managed record operation reservation is incomplete");
      }
      if (row?.canonical_fingerprint !== fingerprint) {
        return { status: "conflict", firstAttemptAt: canonicalAt };
      }
      return {
        status: row.state === "read-back-ok" ? "already-verified" : "reserved",
        firstAttemptAt: canonicalAt,
      };
    },

    async appendRestore(entry) {
      const action = entry.previousValue === null ? "publish" : "update";
      const result = await prepareTenantScoped(
        database,
        entry.tenantId,
        `INSERT INTO domain_change
           (tenant_id, change_id, domain, at, source, action, record_name, record_type,
            previous_value, new_value, actor)
         VALUES (?, ?, ?, ?, 'operator', ?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, change_id) DO NOTHING`,
        [
          entry.operationId,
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
      if (changedRowCount(result) === 1) return "appended";
      const existing = await prepareTenantScoped(
        database,
        entry.tenantId,
        "SELECT domain, at, record_name, record_type, previous_value, new_value, actor FROM domain_change WHERE tenant_id = ? AND change_id = ?",
        [entry.operationId],
      ).first();
      if (!sameLedgerEntry(existing, entry))
        throw new Error("Managed record operation id conflicts with another ledger entry");
      return "already-appended";
    },
  };
}

async function operationFingerprint(
  tenantId: string,
  name: string,
  type: string,
  expectedCurrent: readonly string[],
  proposed: readonly string[],
): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([tenantId, name, type, expectedCurrent, proposed])),
  );
  return [...new Uint8Array(bytes)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function changedRowCount(result: unknown): number {
  const changes =
    typeof result === "object" && result !== null
      ? (result as { meta?: { changes?: unknown } }).meta?.changes
      : undefined;
  return typeof changes === "number" && Number.isSafeInteger(changes) ? changes : 0;
}
function sameLedgerEntry(value: unknown, entry: ManagedRecordRestoreLedgerEntry): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    row.domain === entry.domain &&
    row.record_name === entry.recordName &&
    row.record_type === entry.recordType &&
    row.previous_value === entry.previousValue &&
    row.new_value === entry.newValue &&
    row.actor === entry.actor
  );
}

function changedRecords(
  previousRows: readonly SnapshotRecordRow[],
  currentRows: readonly SnapshotRecordRow[],
  observedOnly: boolean,
): readonly ManagedRecordComparisonRecord[] {
  const grouped = new Map<
    string,
    { previous: SnapshotRecordRow[]; current: SnapshotRecordRow[] }
  >();
  for (const [side, rows] of [
    ["previous", previousRows],
    ["current", currentRows],
  ] as const) {
    for (const row of rows) {
      const key = `${row.record_kind}\u0000${row.lookup_name}\u0000${row.record_type}`;
      const group = grouped.get(key) ?? { previous: [], current: [] };
      group[side].push(row);
      grouped.set(key, group);
    }
  }
  const keys = [...grouped.keys()].sort();
  return keys.flatMap((key) => {
    const group = grouped.get(key);
    if (group === undefined) return [];
    const { previous, current } = group;
    const reference = current[0] ?? previous[0];
    if (reference === undefined) return [];
    const previousState = aggregateState(previous);
    const currentState = aggregateState(current);
    // A lookup that was not made or did not resolve cannot establish a historical change.
    if (
      observedOnly &&
      (previous.length === 0 ||
        current.length === 0 ||
        previousState === "unresolved" ||
        currentState === "unresolved")
    )
      return [];
    const previousValues = values(previous);
    const currentValues = values(current);
    // An RRset is unordered and resolvers rotate answers, so only a change in
    // the set of values is drift.
    if (
      previousState === currentState &&
      sameValues([...previousValues].sort(), [...currentValues].sort())
    ) {
      return [];
    }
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
