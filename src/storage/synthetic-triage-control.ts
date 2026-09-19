export const SYNTHETIC_TRIAGE_CONTROL_REASON = "deployed-browser-synthetic-control" as const;

export interface SyntheticTriageSqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface SyntheticTriageControlDatabase {
  batch(
    commands: readonly SyntheticTriageSqlCommand[],
  ): Promise<readonly { readonly changes: number }[]>;
  all<T>(command: SyntheticTriageSqlCommand): Promise<readonly T[]>;
}

export interface SyntheticTriageControlInput {
  readonly tenantId: string;
  readonly r2Key: string;
  readonly resolvedAt: string;
}

export interface SyntheticTriageControlRow {
  readonly kind: "processing-failure" | "dead-letter";
  readonly attachmentIndex: 0 | -1;
  readonly errorCode: "broken-invariant";
  readonly status: "resolved";
  readonly resolvedAt: string;
}

export type SyntheticTriageControlResult =
  | {
      readonly status: "resolved" | "already-resolved";
      readonly reason: typeof SYNTHETIC_TRIAGE_CONTROL_REASON;
      readonly rows: readonly SyntheticTriageControlRow[];
    }
  | { readonly status: "cardinality-mismatch" };

export interface SyntheticTriageControlStore {
  resolve(input: SyntheticTriageControlInput): Promise<SyntheticTriageControlResult>;
}

interface ResolvedRow {
  readonly tenant_id: string;
  readonly r2_key: string;
  readonly kind: string;
  readonly attachment_index: number;
  readonly error_code: string;
  readonly reprocess_status: string;
  readonly resolved_at: string | null;
  readonly reason: string;
  readonly audit_resolved_at: string;
}

export function createD1SyntheticTriageControlStore(
  database: D1Database,
): SyntheticTriageControlStore {
  const adapter: SyntheticTriageControlDatabase = {
    async batch(commands) {
      const results = await database.batch(
        commands.map((command) => database.prepare(command.sql).bind(...command.params)),
      );
      return results.map((result) => ({ changes: result.results.length }));
    },
    async all<T>(command: SyntheticTriageSqlCommand): Promise<readonly T[]> {
      const result = await database
        .prepare(command.sql)
        .bind(...command.params)
        .all<T>();
      return result.results;
    },
  };
  return { resolve: (input) => resolveSyntheticTriageControl(adapter, input) };
}

/**
 * Resolves the one deliberately malformed deployed-browser control without
 * exposing a general triage suppression operation. D1 batch is the transaction
 * boundary: neither row can resolve separately from its fixed-reason audit row.
 */
export async function resolveSyntheticTriageControl(
  database: SyntheticTriageControlDatabase,
  input: SyntheticTriageControlInput,
): Promise<SyntheticTriageControlResult> {
  const tenantId = required(input.tenantId, "synthetic control tenant");
  const r2Key = required(input.r2Key, "synthetic control archive key");
  const resolvedAt = exactTimestamp(input.resolvedAt);
  const commands = resolutionCommands({ tenantId, r2Key, resolvedAt });
  const results = await database.batch(commands);
  if (results.length !== 2) {
    throw new Error("synthetic triage resolution transaction was inconsistent");
  }
  const updateChanges = results[0]?.changes;
  const auditChanges = results[1]?.changes;
  if (
    !((updateChanges === 2 && auditChanges === 1) || (updateChanges === 0 && auditChanges === 0))
  ) {
    throw new Error("synthetic triage resolution transaction was inconsistent");
  }

  const rows = decodeResolvedRows(
    await database.all<ResolvedRow>({
      sql: `SELECT triage.tenant_id, triage.r2_key, triage.kind,
          triage.attachment_index, triage.error_code, triage.reprocess_status,
          triage.resolved_at, resolution.reason,
          resolution.resolved_at AS audit_resolved_at
        FROM ingest_triage AS triage
        INNER JOIN synthetic_triage_resolution AS resolution
          ON resolution.tenant_id = triage.tenant_id
         AND resolution.r2_key = triage.r2_key
        WHERE triage.tenant_id = ? AND triage.r2_key = ?
          AND triage.error_code = 'broken-invariant'
          AND triage.reprocess_status = 'resolved'
          AND EXISTS (
            SELECT 1 FROM ingest_receipt_event AS receipt
            WHERE receipt.tenant_id = triage.tenant_id
              AND receipt.r2_key = triage.r2_key
              AND receipt.ingest_origin = 'operator-upload'
          )
          AND (
            (triage.kind = 'processing-failure' AND triage.attachment_index = 0)
            OR (triage.kind = 'dead-letter' AND triage.attachment_index = -1)
          )
        ORDER BY CASE triage.kind WHEN 'processing-failure' THEN 0 ELSE 1 END`,
      params: [tenantId, r2Key],
    }),
    tenantId,
    r2Key,
  );
  if (rows === null) return { status: "cardinality-mismatch" };
  return {
    status: updateChanges === 2 ? "resolved" : "already-resolved",
    reason: SYNTHETIC_TRIAGE_CONTROL_REASON,
    rows,
  };
}

function resolutionCommands(input: {
  readonly tenantId: string;
  readonly r2Key: string;
  readonly resolvedAt: string;
}): readonly [SyntheticTriageSqlCommand, SyntheticTriageSqlCommand] {
  const exactUnresolvedPair = `
    SELECT COUNT(*) = 2
      AND SUM(CASE WHEN kind = 'processing-failure' AND attachment_index = 0 THEN 1 ELSE 0 END) = 1
      AND SUM(CASE WHEN kind = 'dead-letter' AND attachment_index = -1 THEN 1 ELSE 0 END) = 1
    FROM ingest_triage
    WHERE tenant_id = ? AND r2_key = ?
      AND error_code = 'broken-invariant'
      AND reprocess_status != 'resolved'
      AND EXISTS (
        SELECT 1 FROM ingest_receipt_event AS receipt
        WHERE receipt.tenant_id = ingest_triage.tenant_id
          AND receipt.r2_key = ingest_triage.r2_key
          AND receipt.ingest_origin = 'operator-upload'
      )`;
  return [
    {
      sql: `UPDATE ingest_triage
        SET reprocess_status = 'resolved', resolved_at = ?, last_seen_at = ?
        WHERE tenant_id = ? AND r2_key = ?
          AND error_code = 'broken-invariant'
          AND reprocess_status != 'resolved'
          AND (
            (kind = 'processing-failure' AND attachment_index = 0)
            OR (kind = 'dead-letter' AND attachment_index = -1)
          )
          AND (${exactUnresolvedPair})
          AND NOT EXISTS (
            SELECT 1 FROM synthetic_triage_resolution
            WHERE tenant_id = ? AND r2_key = ?
          )
        RETURNING id`,
      params: [
        input.resolvedAt,
        input.resolvedAt,
        input.tenantId,
        input.r2Key,
        input.tenantId,
        input.r2Key,
        input.tenantId,
        input.r2Key,
      ],
    },
    {
      sql: `INSERT INTO synthetic_triage_resolution (tenant_id, r2_key, reason, resolved_at)
        SELECT ?, ?, '${SYNTHETIC_TRIAGE_CONTROL_REASON}', ?
        WHERE (
          SELECT COUNT(*) = 2
            AND SUM(CASE WHEN kind = 'processing-failure' AND attachment_index = 0 THEN 1 ELSE 0 END) = 1
            AND SUM(CASE WHEN kind = 'dead-letter' AND attachment_index = -1 THEN 1 ELSE 0 END) = 1
          FROM ingest_triage
          WHERE tenant_id = ? AND r2_key = ?
            AND error_code = 'broken-invariant'
            AND reprocess_status = 'resolved'
            AND resolved_at = ?
            AND EXISTS (
              SELECT 1 FROM ingest_receipt_event AS receipt
              WHERE receipt.tenant_id = ingest_triage.tenant_id
                AND receipt.r2_key = ingest_triage.r2_key
                AND receipt.ingest_origin = 'operator-upload'
            )
        )
        ON CONFLICT (tenant_id, r2_key) DO NOTHING
        RETURNING tenant_id`,
      params: [
        input.tenantId,
        input.r2Key,
        input.resolvedAt,
        input.tenantId,
        input.r2Key,
        input.resolvedAt,
      ],
    },
  ];
}

function decodeResolvedRows(
  values: readonly ResolvedRow[],
  tenantId: string,
  r2Key: string,
): readonly SyntheticTriageControlRow[] | null {
  if (values.length !== 2) return null;
  const expected = [
    { kind: "processing-failure", attachmentIndex: 0 },
    { kind: "dead-letter", attachmentIndex: -1 },
  ] as const;
  const decoded: SyntheticTriageControlRow[] = [];
  for (const [index, value] of values.entries()) {
    const shape = expected[index];
    if (
      shape === undefined ||
      value.tenant_id !== tenantId ||
      value.r2_key !== r2Key ||
      value.kind !== shape.kind ||
      value.attachment_index !== shape.attachmentIndex ||
      value.error_code !== "broken-invariant" ||
      value.reprocess_status !== "resolved" ||
      value.reason !== SYNTHETIC_TRIAGE_CONTROL_REASON ||
      value.resolved_at === null ||
      value.resolved_at !== value.audit_resolved_at
    ) {
      return null;
    }
    decoded.push({
      kind: shape.kind,
      attachmentIndex: shape.attachmentIndex,
      errorCode: "broken-invariant",
      status: "resolved",
      resolvedAt: exactTimestamp(value.resolved_at),
    });
  }
  return decoded;
}

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error(`${label} is required`);
  return normalized;
}

function exactTimestamp(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) {
    throw new Error("synthetic control resolution time is invalid");
  }
  const date = new Date(value);
  if (Number.isNaN(date.valueOf()) || date.toISOString() !== value) {
    throw new Error("synthetic control resolution time is invalid");
  }
  return value;
}
