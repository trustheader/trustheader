import type { IngestMessage, ReportType } from "../shared/types";

export type TriageKind =
  | "unknown"
  | "malformed"
  | "processing-failure"
  | "unmonitored"
  | "unsupported"
  | "duplicate"
  | "archive-missing"
  | "rollup-overflow"
  | "rollup-failed"
  | "dead-letter";

export interface TriageSqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface TriageDatabase {
  run(command: TriageSqlCommand): Promise<{ changes: number }>;
  all<T>(command: TriageSqlCommand): Promise<readonly T[]>;
  first<T>(command: TriageSqlCommand): Promise<T | null>;
}

export function createD1TriageDatabase(db: D1Database): TriageDatabase {
  return {
    async run(command): Promise<{ changes: number }> {
      const result = await db
        .prepare(command.sql)
        .bind(...command.params)
        .run();
      return { changes: result.meta.changes };
    },
    async all<T>(command: TriageSqlCommand): Promise<readonly T[]> {
      const result = await db
        .prepare(command.sql)
        .bind(...command.params)
        .all<T>();
      return result.results;
    },
    first<T>(command: TriageSqlCommand): Promise<T | null> {
      return db
        .prepare(command.sql)
        .bind(...command.params)
        .first<T>();
    },
  };
}

export interface RecordTriageInput {
  readonly message: IngestMessage;
  /** Null until parsing has established the payload's policy domain. Never infer this value. */
  readonly policyDomain: string | null;
  readonly kind: TriageKind;
  readonly detectedReportType: ReportType | null;
  readonly attachmentIndex: number;
  readonly attachmentFilename: string | null;
  readonly attachmentContentType: string | null;
  readonly errorCode: string;
  readonly errorDetail: string;
  readonly attempts: number;
  readonly observedAt: string;
}

export interface TriageRow {
  readonly id: number;
  readonly tenant_id: string;
  readonly r2_key: string;
  readonly policy_domain: string | null;
  readonly kind: TriageKind;
  readonly report_type_hint: ReportType;
  readonly detected_report_type: ReportType | null;
  readonly requested_report_type: ReportType | null;
  readonly attachment_index: number;
  readonly attachment_filename: string | null;
  readonly attachment_content_type: string | null;
  readonly envelope_from: string;
  readonly envelope_to: string;
  readonly message_id: string | null;
  readonly received_at: string;
  readonly raw_size: number;
  readonly sha256: string;
  readonly error_code: string;
  readonly error_detail: string;
  readonly attempt_count: number;
  readonly reprocess_status: "pending" | "requested" | "processing" | "resolved";
  readonly first_seen_at: string;
  readonly last_seen_at: string;
  readonly resolved_at: string | null;
}

export async function recordTriage(db: TriageDatabase, input: RecordTriageInput): Promise<void> {
  await db.run(recordTriageCommand(input, "pending"));
}

export async function recordResolvedTriage(
  db: TriageDatabase,
  input: RecordTriageInput,
): Promise<void> {
  await db.run(recordTriageCommand(input, "resolved"));
}

type ResolvedDuplicateTriageInput = Pick<
  RecordTriageInput,
  "message" | "policyDomain" | "detectedReportType" | "attachmentIndex" | "attempts" | "observedAt"
>;

export async function recordResolvedDuplicateTriage(
  db: TriageDatabase,
  input: ResolvedDuplicateTriageInput,
): Promise<void> {
  await recordResolvedTriage(db, {
    ...input,
    kind: "duplicate",
    attachmentFilename: null,
    attachmentContentType: null,
    errorCode: "duplicate-report",
    errorDetail:
      "The report content was already stored; this raw receipt remains referenced for expiry.",
  });
}

function recordTriageCommand(
  input: RecordTriageInput,
  status: "pending" | "resolved",
): TriageSqlCommand {
  const { message } = input;
  const resolved = status === "resolved";
  return {
    sql: `INSERT INTO ingest_triage (
      tenant_id, r2_key, policy_domain, kind, report_type_hint, detected_report_type,
      requested_report_type, attachment_index, attachment_filename,
      attachment_content_type, envelope_from, envelope_to, message_id,
      received_at, raw_size, sha256, error_code, error_detail, attempt_count,
      reprocess_status, first_seen_at, last_seen_at, resolved_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      '${status}', ?, ?, ${resolved ? "?" : "NULL"})
    ON CONFLICT (tenant_id, r2_key, kind, attachment_index) DO UPDATE SET
      policy_domain = COALESCE(ingest_triage.policy_domain, excluded.policy_domain),
      detected_report_type = excluded.detected_report_type,
      attachment_filename = excluded.attachment_filename,
      attachment_content_type = excluded.attachment_content_type,
      error_code = excluded.error_code,
      error_detail = excluded.error_detail,
      attempt_count = MAX(ingest_triage.attempt_count, excluded.attempt_count),
      reprocess_status = '${status}',
      last_seen_at = excluded.last_seen_at,
      resolved_at = ${resolved ? "excluded.resolved_at" : "NULL"}`,
    params: [
      message.tenantId,
      message.r2Key,
      input.policyDomain,
      input.kind,
      message.reportTypeHint,
      input.detectedReportType,
      input.attachmentIndex,
      input.attachmentFilename,
      input.attachmentContentType,
      message.envelopeFrom,
      message.envelopeTo,
      message.messageId,
      message.receivedAt,
      message.rawSize,
      message.sha256,
      input.errorCode.slice(0, 80),
      input.errorDetail.slice(0, 500),
      input.attempts,
      input.observedAt,
      input.observedAt,
      ...(resolved ? [input.observedAt] : []),
    ],
  };
}

export function listTriage(
  db: TriageDatabase,
  tenantId: string,
  limit: number,
): Promise<readonly TriageRow[]> {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
  return db.all<TriageRow>({
    sql: `SELECT * FROM ingest_triage
      WHERE tenant_id = ? AND reprocess_status != 'resolved'
      ORDER BY last_seen_at DESC, id DESC LIMIT ?`,
    params: [tenantId, safeLimit],
  });
}

export async function countUnknownTriage(db: TriageDatabase, tenantId: string): Promise<number> {
  const row = await db.first<{ count: number }>({
    sql: `SELECT COUNT(*) AS count FROM ingest_triage
      WHERE tenant_id = ? AND kind = 'unknown'`,
    params: [tenantId],
  });
  return row?.count ?? 0;
}

export async function requestTriageReprocess(
  db: TriageDatabase,
  input: {
    readonly tenantId: string;
    readonly id: number;
    readonly reportType: Exclude<ReportType, "unknown">;
    readonly requestedAt: string;
  },
): Promise<boolean> {
  const rows = await db.all<{ id: number }>({
    sql: `UPDATE ingest_triage
      SET requested_report_type = ?, reprocess_status = 'requested',
          last_seen_at = ?, resolved_at = NULL
      WHERE tenant_id = ? AND id = ?
      RETURNING id`,
    params: [input.reportType, input.requestedAt, input.tenantId, input.id],
  });
  return rows.length === 1;
}

export async function resolveClassifiedTriage(
  db: TriageDatabase,
  input: {
    readonly tenantId: string;
    readonly r2Key: string;
    readonly attachmentIndex: number;
    readonly resolvedAt: string;
  },
): Promise<number> {
  const rows = await db.all<{ id: number }>({
    sql: `WITH input (tenant_id, r2_key, attachment_index, resolved_at) AS (
      VALUES (?, ?, ?, ?)
    )
    UPDATE ingest_triage
      SET reprocess_status = 'resolved',
          resolved_at = (SELECT resolved_at FROM input),
          last_seen_at = (SELECT resolved_at FROM input)
      WHERE tenant_id = (SELECT tenant_id FROM input)
        AND r2_key = (SELECT r2_key FROM input)
        AND attachment_index = (SELECT attachment_index FROM input)
        AND kind IN ('unknown', 'malformed', 'processing-failure', 'unmonitored', 'unsupported')
        AND reprocess_status != 'resolved'
      RETURNING id`,
    params: [input.tenantId, input.r2Key, input.attachmentIndex, input.resolvedAt],
  });
  return rows.length;
}
