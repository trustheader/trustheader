import { assertTenantScopedSql, type TenantDatabase, type TenantStatement } from "../data/tenant";
import {
  assessReportAuthenticityFromHistory,
  type CurrentAuthenticityReport,
} from "../ingest/authenticity-history";
import {
  type ReportArcAuthenticationStatus,
  verifyReportArcAuthentication,
} from "../ingest/report-arc-authentication";
import type { Resolver } from "../shared/resolver";
import type { ReportType } from "../shared/types";
import { type ArchiveBucket, decodeArchiveMetadata, Sha256 } from "./archive";
import { loadAuthenticityBaseline } from "./report-authenticity";
import { reportIsSupersededSql } from "./report-writer";

export const RECEIPT_AUTHENTICITY_REFRESH_ROUTE_PATH =
  "/api/v1/receipts/:receiptId/authenticity-refresh";

export interface ReceiptAuthenticityRefreshInput {
  readonly database: TenantDatabase;
  readonly archive: Pick<ArchiveBucket, "get">;
  readonly resolver: Resolver;
  readonly tenantId: string;
  readonly receiptId: number;
  readonly actor: string;
  readonly assessedAt: string;
  readonly maxRawBytes: number;
}

export interface ReceiptAuthenticityReplayReference {
  readonly tenantId: string;
  readonly reportId: number;
  readonly r2Key: string;
  readonly reportType: "dmarc-aggregate";
}

export type ReceiptAuthenticityRefreshResult =
  | { readonly status: "not-found" }
  | {
      readonly status: "unsupported";
      readonly reason:
        | "not-smtp"
        | "report-cardinality"
        | "report-type"
        | "superseded"
        | "evidence-unavailable";
    }
  | { readonly status: "retention-expired" }
  | { readonly status: "archive-missing" }
  | { readonly status: "archive-integrity-failed" }
  | { readonly status: "conflict" }
  | {
      readonly status: "applied";
      readonly reportId: number;
      readonly verification: "verified-pass" | "verified-fail";
      readonly changed: boolean;
      readonly replayReference: ReceiptAuthenticityReplayReference | null;
    };

interface RefreshTarget {
  readonly receiptId: number;
  readonly receiptR2Key: string;
  readonly receiptReceivedAt: string;
  readonly receiptRawDeletedAt: string | null;
  readonly ingestOrigin: string;
  readonly reportId: number;
  readonly reportType: ReportType;
  readonly reporterEmail: string;
  readonly externalReportId: string;
  readonly superseded: boolean;
  readonly policyDomain: string;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly reportR2Key: string;
  readonly reportReceivedAt: string;
  readonly rawSize: number;
  readonly sha256: string;
  readonly envelopeFrom: string;
  readonly volume: number;
  readonly provenanceSource: "arc-sealed-receipt" | "operator-upload" | null;
  readonly provenanceObservedAt: string | null;
  readonly sourceEventId: string | null;
  readonly spfAligned: number | null;
  readonly dkimAligned: number | null;
  readonly assessedAt: string | null;
  readonly detail: string | null;
  readonly confidenceScore: number | null;
  readonly flagged: number | null;
  readonly excludedByDefault: number | null;
  readonly effectiveDisposition: "include" | "exclude" | null;
  readonly overrideDecision: "include" | "exclude" | "clear" | null;
  readonly overrideCommitOrder: number;
  readonly replayState: "pending" | "in-flight" | "completed" | "failed" | null;
  readonly senderReasonCode: string | null;
}

export async function refreshReceiptAuthenticity(
  input: ReceiptAuthenticityRefreshInput,
): Promise<ReceiptAuthenticityRefreshResult> {
  const tenantId = requiredString(input.tenantId, "tenant ID").trim();
  const actor = requiredString(input.actor, "actor").trim();
  if (actor.length > 512) throw new Error("Refresh actor exceeds the audit limit.");
  if (!Number.isSafeInteger(input.receiptId) || input.receiptId < 1) {
    throw new Error("Receipt ID must be a positive integer.");
  }
  if (!Number.isSafeInteger(input.maxRawBytes) || input.maxRawBytes < 1) {
    throw new Error("Maximum raw receipt bytes must be a positive integer.");
  }
  if (!Number.isFinite(Date.parse(input.assessedAt))) {
    throw new Error("Refresh assessment time is invalid.");
  }
  if (input.database.batch === undefined) throw new Error("Atomic D1 batch support is required.");

  const rows = await readTargetRows(input.database, tenantId, input.receiptId);
  if (rows.length === 0) return { status: "not-found" };
  const receipt = rows[0];
  if (receipt === undefined || receipt.receiptId !== input.receiptId)
    return { status: "not-found" };
  if (receipt.ingestOrigin !== "smtp") {
    return { status: "unsupported", reason: "not-smtp" };
  }
  if (receipt.receiptRawDeletedAt !== null) return { status: "retention-expired" };
  if (rows.length !== 1 || receipt.reportId === 0) {
    return { status: "unsupported", reason: "report-cardinality" };
  }
  if (receipt.reportType !== "dmarc-aggregate") {
    return { status: "unsupported", reason: "report-type" };
  }
  // Its replacement is already counted, so including this one would count the report twice.
  if (receipt.superseded) return { status: "unsupported", reason: "superseded" };
  const receiptTime = Date.parse(receipt.receiptReceivedAt);
  if (!Number.isFinite(receiptTime) || receipt.receiptReceivedAt !== receipt.reportReceivedAt) {
    return { status: "archive-integrity-failed" };
  }

  const archived = await input.archive.get(receipt.receiptR2Key);
  if (archived === null) return { status: "archive-missing" };
  const metadata = decodeArchiveMetadata(archived.customMetadata);
  if (
    metadata === null ||
    archived.customMetadata?.["ingest-origin"] !== "smtp" ||
    receipt.receiptR2Key !== receipt.reportR2Key ||
    metadata.ingestOrigin !== "smtp" ||
    metadata.receivedAt !== receipt.receiptReceivedAt ||
    metadata.rawSize !== receipt.rawSize ||
    metadata.sha256 !== receipt.sha256 ||
    metadata.envelopeFrom !== receipt.envelopeFrom ||
    receipt.rawSize > input.maxRawBytes
  ) {
    await archived.body.cancel().catch(() => undefined);
    return { status: "archive-integrity-failed" };
  }
  const raw = await readExactArchiveBytes(archived.body, receipt.rawSize, input.maxRawBytes);
  if (raw === null) return { status: "archive-integrity-failed" };
  const digest = new Sha256();
  digest.update(raw);
  if (digest.hex() !== receipt.sha256) return { status: "archive-integrity-failed" };

  const durableVerification = storedVerification(receipt);
  if (durableVerification !== null) {
    const audited = await appendSuccessAudit(input.database, receipt, {
      tenantId,
      receiptId: input.receiptId,
      actor,
      at: input.assessedAt,
    });
    if (!audited) return { status: "conflict" };
    return {
      status: "applied",
      reportId: receipt.reportId,
      verification: durableVerification,
      changed: false,
      replayReference: null,
    };
  }
  if (receipt.provenanceSource !== null) {
    return { status: "unsupported", reason: "evidence-unavailable" };
  }

  const reporterDomain = domainFromAddress(receipt.reporterEmail);
  if (reporterDomain === null) return { status: "unsupported", reason: "evidence-unavailable" };
  const verification = await verifyReportArcAuthentication(
    raw,
    reporterDomain,
    receipt.receiptReceivedAt,
    input.resolver,
  );
  if (verification.status === "unavailable" || verification.evidence.provenance === null) {
    return { status: "unsupported", reason: "evidence-unavailable" };
  }

  const current: CurrentAuthenticityReport = {
    reportType: receipt.reportType,
    reporterEmail: receipt.reporterEmail,
    externalReportId: receipt.externalReportId,
    policyDomain: receipt.policyDomain,
    envelopeFrom: receipt.envelopeFrom,
    periodStart: receipt.periodStart,
    periodEnd: receipt.periodEnd,
    receivedAt: receipt.reportReceivedAt,
    volume: receipt.volume,
    authenticationEvidence: verification.evidence,
  };
  const baseline = await loadAuthenticityBaseline(
    tenantHistoryDatabase(input.database),
    tenantId,
    current,
  );
  const assessment = assessReportAuthenticityFromHistory(current, baseline).assessment;
  const excludedByDefault =
    verification.status !== "verified-pass" || assessment.excludeFromAnalyticsByDefault;
  const defaultDisposition = excludedByDefault ? "exclude" : "include";
  const effectiveDisposition = effectiveDispositionForOverride(
    defaultDisposition,
    receipt.overrideDecision,
  );
  const newlyIncluded =
    receipt.effectiveDisposition === "exclude" && effectiveDisposition === "include";
  const shouldReturnReplay =
    newlyIncluded &&
    (receipt.replayState === null ||
      receipt.replayState === "pending" ||
      receipt.replayState === "failed");

  const operationParams = JSON.stringify({
    receiptId: String(input.receiptId),
    refreshOperationId: crypto.randomUUID(),
  });
  const statements: TenantStatement[] = [
    prepare(
      input.database,
      `UPDATE report
       SET authenticity_envelope_from = ?, authenticity_spf_aligned = ?,
           authenticity_dkim_aligned = ?, authenticity_assessed_at = ?,
           authenticity_detail = ?, authenticity_provenance_source = ?,
           authenticity_provenance_observed_at = ?, authenticity_source_event_id = ?,
           authenticity_confidence_score = ?, authenticity_flagged = ?,
           authenticity_excluded_by_default = ?, authenticity_effective_disposition = ?
       WHERE tenant_id = ? AND id = ?
         AND report_type = ? AND reporter_email = ? AND external_report_id = ?
         AND policy_domain = ? AND period_start = ? AND period_end = ?
         AND r2_key = ? AND received_at = ? AND raw_size = ? AND sha256 = ?
         AND COALESCE((
           SELECT SUM(detail.count) FROM dmarc_row AS detail
           WHERE detail.tenant_id = report.tenant_id AND detail.report_id = report.id
         ), 0) = ?
         AND (
           SELECT COUNT(*) FROM report AS receipt_child
           WHERE receipt_child.tenant_id = report.tenant_id
             AND receipt_child.r2_key = report.r2_key
         ) = 1
         AND EXISTS (
           SELECT 1 FROM ingest_receipt_event AS receipt
           WHERE receipt.tenant_id = report.tenant_id AND receipt.id = ?
             AND receipt.r2_key = report.r2_key AND receipt.received_at = report.received_at
             AND receipt.ingest_origin = 'smtp' AND receipt.raw_deleted_at IS NULL
         )
         AND authenticity_envelope_from IS ? AND authenticity_spf_aligned IS ?
         AND authenticity_dkim_aligned IS ? AND authenticity_assessed_at IS ?
         AND authenticity_detail IS ? AND authenticity_provenance_source IS ?
         AND authenticity_provenance_observed_at IS ? AND authenticity_source_event_id IS ?
         AND authenticity_confidence_score IS ? AND authenticity_flagged IS ?
         AND authenticity_excluded_by_default IS ?
         AND authenticity_effective_disposition IS ?
         AND COALESCE((
           SELECT MAX(history.commit_order) FROM report_authenticity_override AS history
           WHERE history.tenant_id = report.tenant_id AND history.report_id = report.id
         ), 0) = ?
         AND COALESCE((
           SELECT replay.state FROM report_authenticity_replay AS replay
           WHERE replay.tenant_id = report.tenant_id AND replay.report_id = report.id
         ), '') = ?
       RETURNING id`,
      [
        receipt.envelopeFrom,
        verification.evidence.spfAligned,
        verification.evidence.dkimAligned,
        input.assessedAt,
        assessment.limitation,
        verification.evidence.provenance.source,
        verification.evidence.provenance.observedAt,
        verification.evidence.provenance.sourceEventId,
        assessment.confidenceScore,
        assessment.flagged ? 1 : 0,
        excludedByDefault ? 1 : 0,
        effectiveDisposition,
        tenantId,
        receipt.reportId,
        receipt.reportType,
        receipt.reporterEmail,
        receipt.externalReportId,
        receipt.policyDomain,
        receipt.periodStart,
        receipt.periodEnd,
        receipt.reportR2Key,
        receipt.reportReceivedAt,
        receipt.rawSize,
        receipt.sha256,
        receipt.volume,
        receipt.receiptId,
        receipt.envelopeFrom,
        receipt.spfAligned,
        receipt.dkimAligned,
        receipt.assessedAt,
        receipt.detail,
        receipt.provenanceSource,
        receipt.provenanceObservedAt,
        receipt.sourceEventId,
        receipt.confidenceScore,
        receipt.flagged,
        receipt.excludedByDefault,
        receipt.effectiveDisposition,
        receipt.overrideCommitOrder,
        receipt.replayState ?? "",
      ],
    ),
    prepare(
      input.database,
      `INSERT INTO audit_event (
         tenant_id, actor_key, method, route_path, path_params_json, outcome, occurred_at
       )
       SELECT ?, ?, 'POST', ?, ?, 200, ?
       WHERE changes() = 1`,
      [tenantId, actor, RECEIPT_AUTHENTICITY_REFRESH_ROUTE_PATH, operationParams, input.assessedAt],
    ),
    prepare(
      input.database,
      `DELETE FROM report_authenticity_reason
       WHERE tenant_id = ? AND report_id = ?
         AND ${operationAuditExistsSql()}`,
      [
        tenantId,
        receipt.reportId,
        ...operationAuditParams(tenantId, actor, operationParams, input.assessedAt),
      ],
    ),
  ];
  for (const [index, reason] of assessment.reasons.entries()) {
    statements.push(
      prepare(
        input.database,
        `INSERT INTO report_authenticity_reason (
           tenant_id, report_id, reason_index, code, signal, detail
         )
         SELECT ?, ?, ?, ?, ?, ?
         WHERE ${operationAuditExistsSql()}`,
        [
          tenantId,
          receipt.reportId,
          index,
          reason.code,
          reason.signal,
          reason.detail,
          ...operationAuditParams(tenantId, actor, operationParams, input.assessedAt),
        ],
      ),
    );
  }
  if (newlyIncluded && (receipt.replayState === null || receipt.replayState === "failed")) {
    statements.push(
      prepare(
        input.database,
        `INSERT INTO report_authenticity_replay (
           tenant_id, report_id, state, failure_detail, claim_token, updated_at
         )
         SELECT ?, ?, 'pending', NULL, NULL, ?
         WHERE ${operationAuditExistsSql()}
         ON CONFLICT (tenant_id, report_id) DO UPDATE SET
           state = 'pending', failure_detail = NULL, claim_token = NULL,
           updated_at = excluded.updated_at
         WHERE report_authenticity_replay.state = 'failed'`,
        [
          tenantId,
          receipt.reportId,
          input.assessedAt,
          ...operationAuditParams(tenantId, actor, operationParams, input.assessedAt),
        ],
      ),
    );
  } else if (
    effectiveDisposition === "exclude" &&
    (receipt.replayState === "pending" || receipt.replayState === "in-flight")
  ) {
    statements.push(
      prepare(
        input.database,
        `UPDATE report_authenticity_replay
         SET state = 'failed', failure_detail = ?, claim_token = NULL, updated_at = ?
         WHERE tenant_id = ? AND report_id = ? AND state IN ('pending', 'in-flight')
           AND ${operationAuditExistsSql()}`,
        [
          "Replay cancelled by an effective exclusion.",
          input.assessedAt,
          tenantId,
          receipt.reportId,
          ...operationAuditParams(tenantId, actor, operationParams, input.assessedAt),
        ],
      ),
    );
  }

  const results = await input.database.batch(statements);
  const updateChanges = statementChanges(results[0]);
  const auditChanges = statementChanges(results[1]);
  if (updateChanges === 0 && auditChanges === 0) return { status: "conflict" };
  if (updateChanges !== 1 || auditChanges !== 1) {
    throw new Error("Atomic receipt authenticity refresh guard was inconsistent.");
  }
  return {
    status: "applied",
    reportId: receipt.reportId,
    verification: verification.status,
    changed: true,
    replayReference: shouldReturnReplay
      ? {
          tenantId,
          reportId: receipt.reportId,
          r2Key: receipt.reportR2Key,
          reportType: receipt.reportType,
        }
      : null,
  };
}

async function readTargetRows(
  database: TenantDatabase,
  tenantId: string,
  receiptId: number,
): Promise<readonly RefreshTarget[]> {
  const sql = `
    SELECT
      receipt.id AS receipt_id, receipt.r2_key AS receipt_r2_key,
      receipt.received_at AS receipt_received_at, receipt.raw_deleted_at AS receipt_raw_deleted_at,
      receipt.ingest_origin,
      report.id AS report_id, report.report_type, report.reporter_email,
      report.external_report_id, ${reportIsSupersededSql} AS superseded, report.policy_domain, report.period_start,
      report.period_end, report.r2_key AS report_r2_key,
      report.received_at AS report_received_at, report.raw_size, report.sha256,
      report.authenticity_envelope_from, report.authenticity_spf_aligned,
      report.authenticity_dkim_aligned, report.authenticity_assessed_at,
      report.authenticity_detail, report.authenticity_provenance_source,
      report.authenticity_provenance_observed_at, report.authenticity_source_event_id,
      report.authenticity_confidence_score, report.authenticity_flagged,
      report.authenticity_excluded_by_default,
      report.authenticity_effective_disposition,
      COALESCE((SELECT SUM(detail.count) FROM dmarc_row AS detail
        WHERE detail.tenant_id = report.tenant_id AND detail.report_id = report.id), 0) AS volume,
      (SELECT history.decision FROM report_authenticity_override AS history
        WHERE history.tenant_id = report.tenant_id AND history.report_id = report.id
        ORDER BY history.commit_order DESC LIMIT 1) AS override_decision,
      COALESCE((SELECT MAX(history.commit_order) FROM report_authenticity_override AS history
        WHERE history.tenant_id = report.tenant_id AND history.report_id = report.id), 0)
        AS override_commit_order,
      (SELECT replay.state FROM report_authenticity_replay AS replay
        WHERE replay.tenant_id = report.tenant_id AND replay.report_id = report.id) AS replay_state,
      (SELECT reason.code FROM report_authenticity_reason AS reason
        WHERE reason.tenant_id = report.tenant_id AND reason.report_id = report.id
          AND reason.reason_index = 0) AS sender_reason_code
    FROM ingest_receipt_event AS receipt
    LEFT JOIN report
      ON report.tenant_id = receipt.tenant_id AND report.r2_key = receipt.r2_key
    WHERE receipt.tenant_id = ? AND receipt.id = ?
    ORDER BY report.id
    LIMIT 2
  `;
  assertTenantScopedSql(sql);
  const result = await database.prepare(sql).bind(tenantId, receiptId).all();
  return result.results.map(targetRow);
}

function targetRow(value: unknown): RefreshTarget {
  const row = record(value);
  const reportId = row.report_id === null ? 0 : requiredPositiveInteger(row.report_id, "report ID");
  const reportType =
    row.report_type === null ? "dmarc-aggregate" : reportTypeValue(row.report_type);
  return {
    receiptId: requiredPositiveInteger(row.receipt_id, "receipt ID"),
    receiptR2Key: requiredString(row.receipt_r2_key, "receipt archive key"),
    receiptReceivedAt: requiredString(row.receipt_received_at, "receipt time"),
    receiptRawDeletedAt: nullableString(row.receipt_raw_deleted_at),
    ingestOrigin: requiredString(row.ingest_origin, "receipt origin"),
    reportId,
    reportType,
    reporterEmail: nullableString(row.reporter_email) ?? "",
    externalReportId: nullableString(row.external_report_id) ?? "",
    superseded: row.superseded === 1,
    policyDomain: nullableString(row.policy_domain) ?? "",
    periodStart: nullableInteger(row.period_start) ?? 0,
    periodEnd: nullableInteger(row.period_end) ?? 0,
    reportR2Key: nullableString(row.report_r2_key) ?? "",
    reportReceivedAt: nullableString(row.report_received_at) ?? "",
    rawSize: nullableInteger(row.raw_size) ?? -1,
    sha256: nullableString(row.sha256) ?? "",
    envelopeFrom: nullableString(row.authenticity_envelope_from) ?? "",
    volume: nullableInteger(row.volume) ?? 0,
    provenanceSource: provenanceSource(row.authenticity_provenance_source),
    provenanceObservedAt: nullableString(row.authenticity_provenance_observed_at),
    sourceEventId: nullableString(row.authenticity_source_event_id),
    spfAligned: nullableBooleanInteger(row.authenticity_spf_aligned),
    dkimAligned: nullableBooleanInteger(row.authenticity_dkim_aligned),
    assessedAt: nullableString(row.authenticity_assessed_at),
    detail: nullableString(row.authenticity_detail),
    confidenceScore: nullableInteger(row.authenticity_confidence_score),
    flagged: nullableBooleanInteger(row.authenticity_flagged),
    excludedByDefault: nullableBooleanInteger(row.authenticity_excluded_by_default),
    effectiveDisposition: disposition(row.authenticity_effective_disposition),
    overrideDecision: overrideDecision(row.override_decision),
    overrideCommitOrder: nullableInteger(row.override_commit_order) ?? 0,
    replayState: replayState(row.replay_state),
    senderReasonCode: nullableString(row.sender_reason_code),
  };
}

async function readExactArchiveBytes(
  body: ReadableStream<Uint8Array>,
  expectedSize: number,
  maximumSize: number,
): Promise<Uint8Array | null> {
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize > maximumSize) {
    await body.cancel().catch(() => undefined);
    return null;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if (!(next.value instanceof Uint8Array)) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      length += next.value.byteLength;
      if (length > expectedSize || length > maximumSize) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(next.value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return null;
  } finally {
    reader.releaseLock();
  }
  if (length !== expectedSize) return null;
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function storedVerification(
  target: RefreshTarget,
): Exclude<ReportArcAuthenticationStatus, "unavailable"> | null {
  if (
    target.provenanceSource !== "arc-sealed-receipt" ||
    target.provenanceObservedAt === null ||
    target.sourceEventId === null ||
    target.sourceEventId.trim() === ""
  ) {
    return null;
  }
  if (target.senderReasonCode === "sender-authentication-passed") return "verified-pass";
  if (target.senderReasonCode === "sender-authentication-failed") return "verified-fail";
  throw new Error("Stored ARC authenticity verdict is incomplete.");
}

function effectiveDispositionForOverride(
  defaultDisposition: "include" | "exclude",
  decision: RefreshTarget["overrideDecision"],
): "include" | "exclude" {
  return decision === null || decision === "clear" ? defaultDisposition : decision;
}

function tenantHistoryDatabase(database: TenantDatabase) {
  return {
    async all<T>(command: { readonly sql: string; readonly params: readonly unknown[] }) {
      assertTenantScopedSql(command.sql);
      const result = await database
        .prepare(command.sql)
        .bind(...command.params)
        .all();
      return result.results as readonly T[];
    },
  };
}

async function appendSuccessAudit(
  database: TenantDatabase,
  target: RefreshTarget,
  input: {
    readonly tenantId: string;
    readonly receiptId: number;
    readonly actor: string;
    readonly at: string;
  },
): Promise<boolean> {
  const params = JSON.stringify({ receiptId: String(input.receiptId) });
  const result = await prepare(
    database,
    `INSERT INTO audit_event (
       tenant_id, actor_key, method, route_path, path_params_json, outcome, occurred_at
     )
     SELECT ?, ?, 'POST', ?, ?, 200, ?
     WHERE EXISTS (
       SELECT 1
       FROM ingest_receipt_event AS receipt
       INNER JOIN report
         ON report.tenant_id = receipt.tenant_id AND report.r2_key = receipt.r2_key
       WHERE receipt.tenant_id = ? AND receipt.id = ?
         AND receipt.r2_key = ? AND receipt.received_at = ?
         AND receipt.ingest_origin = 'smtp' AND receipt.raw_deleted_at IS NULL
         AND report.id = ? AND report.report_type = ? AND report.reporter_email = ?
         AND report.external_report_id = ? AND report.policy_domain = ?
         AND report.period_start = ? AND report.period_end = ?
         AND report.r2_key = ? AND report.received_at = ?
         AND report.raw_size = ? AND report.sha256 = ?
         AND report.authenticity_envelope_from IS ?
         AND report.authenticity_spf_aligned IS ?
         AND report.authenticity_dkim_aligned IS ?
         AND report.authenticity_assessed_at IS ?
         AND report.authenticity_detail IS ?
         AND report.authenticity_provenance_source IS ?
         AND report.authenticity_provenance_observed_at IS ?
         AND report.authenticity_source_event_id IS ?
         AND report.authenticity_confidence_score IS ?
         AND report.authenticity_flagged IS ?
         AND report.authenticity_excluded_by_default IS ?
         AND report.authenticity_effective_disposition IS ?
         AND (
           SELECT COUNT(*) FROM report AS receipt_child
           WHERE receipt_child.tenant_id = receipt.tenant_id
             AND receipt_child.r2_key = receipt.r2_key
         ) = 1
         AND EXISTS (
           SELECT 1 FROM report_authenticity_reason AS reason
           WHERE reason.tenant_id = report.tenant_id AND reason.report_id = report.id
             AND reason.reason_index = 0 AND reason.code = ?
         )
     )`,
    [
      input.tenantId,
      input.actor,
      RECEIPT_AUTHENTICITY_REFRESH_ROUTE_PATH,
      params,
      input.at,
      input.tenantId,
      target.receiptId,
      target.receiptR2Key,
      target.receiptReceivedAt,
      target.reportId,
      target.reportType,
      target.reporterEmail,
      target.externalReportId,
      target.policyDomain,
      target.periodStart,
      target.periodEnd,
      target.reportR2Key,
      target.reportReceivedAt,
      target.rawSize,
      target.sha256,
      target.envelopeFrom,
      target.spfAligned,
      target.dkimAligned,
      target.assessedAt,
      target.detail,
      target.provenanceSource,
      target.provenanceObservedAt,
      target.sourceEventId,
      target.confidenceScore,
      target.flagged,
      target.excludedByDefault,
      target.effectiveDisposition,
      target.senderReasonCode,
    ],
  ).run();
  return statementChanges(result) === 1;
}

function operationAuditExistsSql(): string {
  return `EXISTS (
    SELECT 1 FROM audit_event AS refresh_audit
    WHERE refresh_audit.tenant_id = ? AND refresh_audit.actor_key = ?
      AND refresh_audit.method = 'POST' AND refresh_audit.route_path = ?
      AND refresh_audit.path_params_json = ? AND refresh_audit.outcome = 200
      AND refresh_audit.occurred_at = ?
  )`;
}

function operationAuditParams(
  tenantId: string,
  actor: string,
  pathParams: string,
  at: string,
): readonly unknown[] {
  return [tenantId, actor, RECEIPT_AUTHENTICITY_REFRESH_ROUTE_PATH, pathParams, at];
}

function prepare(
  database: TenantDatabase,
  sql: string,
  params: readonly unknown[],
): TenantStatement {
  assertTenantScopedSql(sql);
  return database.prepare(sql).bind(...params);
}

function statementChanges(value: unknown): number {
  const result = record(value);
  if (Array.isArray(result.results) && result.results.length > 0) return result.results.length;
  const meta = recordOrNull(result.meta);
  const changes = result.changes ?? meta?.changes;
  if (typeof changes !== "number" || !Number.isSafeInteger(changes)) {
    throw new Error("D1 batch result did not report statement changes.");
  }
  return changes;
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Stored receipt authenticity row is invalid.");
  }
  return value as Record<string, unknown>;
}

function recordOrNull(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} is required.`);
  return value;
}

function nullableString(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new Error("Stored receipt authenticity string is invalid.");
  return value;
}

function requiredPositiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} is invalid.`);
  }
  return value;
}

function nullableInteger(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error("Stored receipt authenticity integer is invalid.");
  }
  return value;
}

function nullableBooleanInteger(value: unknown): 0 | 1 | null {
  if (value === null) return null;
  if (value !== 0 && value !== 1) throw new Error("Stored authenticity boolean is invalid.");
  return value;
}

function provenanceSource(value: unknown): RefreshTarget["provenanceSource"] {
  if (value === null || value === "arc-sealed-receipt" || value === "operator-upload") return value;
  throw new Error("Stored authenticity provenance is invalid.");
}

function disposition(value: unknown): RefreshTarget["effectiveDisposition"] {
  if (value === null || value === "include" || value === "exclude") return value;
  throw new Error("Stored authenticity disposition is invalid.");
}

function overrideDecision(value: unknown): RefreshTarget["overrideDecision"] {
  if (value === null || value === "include" || value === "exclude" || value === "clear")
    return value;
  throw new Error("Stored authenticity override is invalid.");
}

function replayState(value: unknown): RefreshTarget["replayState"] {
  if (
    value === null ||
    value === "pending" ||
    value === "in-flight" ||
    value === "completed" ||
    value === "failed"
  ) {
    return value;
  }
  throw new Error("Stored authenticity replay state is invalid.");
}

function reportTypeValue(value: unknown): ReportType {
  if (
    value === "dmarc-aggregate" ||
    value === "dmarc-failure" ||
    value === "tlsrpt" ||
    value === "unknown"
  ) {
    return value;
  }
  throw new Error("Stored report type is invalid.");
}

function domainFromAddress(value: string): string | null {
  const separator = value.lastIndexOf("@");
  const domain = (separator < 0 ? value : value.slice(separator + 1)).trim().toLowerCase();
  return domain === "" || domain.length > 253 ? null : domain;
}
