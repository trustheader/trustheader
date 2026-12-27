import type {
  ReportAuthenticityOverrideMutation,
  ReportAuthenticityOverrideMutationResult,
  ReportAuthenticityOverrideStore,
} from "../api/report-authenticity";
import { messageCountSql, messageTotalSql } from "../data/message-counts";
import type { TenantDatabase, TenantStatement } from "../data/tenant";
import { assertTenantScopedSql } from "../data/tenant";
import type {
  AuthenticityHistoryReport,
  CurrentAuthenticityReport,
} from "../ingest/authenticity-history";
import type { ReportAuthenticationProvenance, ReportType } from "../shared/types";
import type { RollupPoint } from "./analytics";
import type { ReportDatabase } from "./report-writer";

export interface AuthenticitySqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface AuthenticityHistoryDatabase {
  all?<T>(command: AuthenticitySqlCommand): Promise<readonly T[]>;
}

export interface PendingAuthenticityReplayReference {
  readonly tenantId: string;
  readonly reportId: number;
  readonly r2Key: string;
  readonly reportType: ReportType;
}

export interface AuthenticityReplayReportMetadata {
  readonly policyDomain: string;
  readonly reporterOrg: string | null;
  readonly receivedAt: string;
  readonly periodStart: number;
  readonly periodEnd: number;
}

export interface AuthenticityReplayDetailRow {
  readonly sourceIp: string;
  readonly count: number;
  readonly dkimEvaluated: string;
  readonly spfEvaluated: string;
  readonly envelopeTo: string | null;
}

export async function listPendingAuthenticityReplayReferences(
  database: ReportDatabase,
  limit = 32,
): Promise<readonly PendingAuthenticityReplayReference[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Authenticity replay drain limit must be 1 through 100.");
  }
  if (database.all === undefined) {
    throw new Error("Authenticity replay drain requires bounded D1 reads.");
  }
  const rows = await database.all<Record<string, unknown>>({
    sql: `
      SELECT replay.tenant_id, replay.report_id, report.r2_key, report.report_type
      FROM report_authenticity_replay AS replay
      INNER JOIN report
        ON report.tenant_id = replay.tenant_id
       AND report.id = replay.report_id
      WHERE replay.state = 'pending'
        AND report.authenticity_effective_disposition = 'include'
      ORDER BY replay.updated_at, replay.tenant_id, replay.report_id
      LIMIT ?
    `,
    params: [limit],
  });
  return rows.map((row) => ({
    tenantId: requiredString(row.tenant_id),
    reportId: requiredPositiveInteger(row.report_id),
    r2Key: requiredString(row.r2_key),
    reportType: reportTypeValue(row.report_type),
  }));
}

export async function drainPendingAuthenticityReplays(
  database: ReportDatabase,
  enqueue: (reference: PendingAuthenticityReplayReference) => Promise<unknown>,
  limit = 32,
): Promise<void> {
  const pending = await listPendingAuthenticityReplayReferences(database, limit);
  let enqueueFailures = 0;
  let markingFailures = 0;
  for (const reference of pending) {
    try {
      await enqueue(reference);
    } catch {
      enqueueFailures += 1;
    }
    try {
      await markAuthenticityReplayEnqueueAttempt(database, reference, new Date().toISOString());
    } catch {
      markingFailures += 1;
    }
  }
  if (enqueueFailures > 0 || markingFailures > 0) {
    throw new Error(
      `Authenticity replay drain failed to enqueue ${String(
        enqueueFailures,
      )} row(s) and failed to record ${String(markingFailures)} attempt(s).`,
    );
  }
}

async function markAuthenticityReplayEnqueueAttempt(
  database: ReportDatabase,
  reference: PendingAuthenticityReplayReference,
  attemptedAt: string,
): Promise<void> {
  await database.batch([
    {
      sql: `
        UPDATE report_authenticity_replay
        SET updated_at = ?
        WHERE tenant_id = ? AND report_id = ? AND state = 'pending'
      `,
      params: [attemptedAt, reference.tenantId, reference.reportId],
    },
  ]);
}

export const authenticityBaselineSql = `
  SELECT
    r.report_type,
    r.reporter_email,
    r.external_report_id,
    r.policy_domain,
    r.authenticity_envelope_from,
    r.period_start,
    r.period_end,
    r.received_at,
    ${messageTotalSql("d.count")} AS volume,
    r.authenticity_provenance_source,
    r.authenticity_provenance_observed_at,
    r.authenticity_source_event_id,
    r.authenticity_effective_disposition
  FROM report AS r
  LEFT JOIN dmarc_row AS d
    ON d.tenant_id = r.tenant_id AND d.report_id = r.id
  WHERE r.tenant_id = ?
    AND r.report_type = 'dmarc-aggregate'
    AND lower(substr(r.reporter_email, instr(r.reporter_email, '@') + 1)) = ?
    AND lower(r.policy_domain) = ?
    AND r.received_at >= ?
    AND r.received_at < ?
    AND (
      (
        r.authenticity_provenance_source = 'operator-upload'
        AND r.authenticity_source_event_id IS NULL
      )
      OR (
        r.authenticity_provenance_source = 'arc-sealed-receipt'
        AND r.authenticity_source_event_id IS NOT NULL
        AND trim(r.authenticity_source_event_id) <> ''
      )
    )
    AND r.authenticity_effective_disposition = 'include'
  GROUP BY r.tenant_id, r.id
  ORDER BY r.received_at DESC, r.id DESC
  LIMIT 30
`;

export async function loadAuthenticityBaseline(
  database: AuthenticityHistoryDatabase,
  tenantId: string,
  current: CurrentAuthenticityReport,
): Promise<readonly AuthenticityHistoryReport[]> {
  if (database.all === undefined) return [];
  const reporterDomain = emailDomain(current.reporterEmail);
  const receivedAt = Date.parse(current.receivedAt);
  if (reporterDomain === null || !Number.isFinite(receivedAt)) return [];
  const cutoff = new Date(receivedAt - 90 * 86_400_000).toISOString();
  const rows = await database.all<Record<string, unknown>>({
    sql: authenticityBaselineSql,
    params: [
      tenantId,
      reporterDomain,
      normalizeDomain(current.policyDomain),
      cutoff,
      current.receivedAt,
    ],
  });
  return rows.map(historyReportFromRow);
}

export async function claimPendingAuthenticityReplay(
  database: ReportDatabase,
  tenantId: string,
  reportId: number,
  claimedAt: string,
): Promise<{
  readonly claimToken: string;
  readonly points: readonly RollupPoint[];
  readonly report: AuthenticityReplayReportMetadata;
  readonly details: readonly AuthenticityReplayDetailRow[];
} | null> {
  if (database.all === undefined) {
    throw new Error("Atomic authenticity replay claiming is required.");
  }
  const databaseAll = database.all.bind(database);
  const all = <T>(command: AuthenticitySqlCommand) => databaseAll<T>(command);
  const claimTimestamp = claimedAt.trim();
  if (claimTimestamp === "") {
    throw new Error("An authenticity replay claim requires a timestamp.");
  }
  const claimToken = crypto.randomUUID();
  const claims = await all<Record<string, unknown>>({
    sql: `
      UPDATE report_authenticity_replay
      SET state = 'in-flight', failure_detail = NULL, claim_token = ?, updated_at = ?
      WHERE tenant_id = ? AND report_id = ? AND state = 'pending'
        AND EXISTS (
          SELECT 1 FROM report
          WHERE report.tenant_id = report_authenticity_replay.tenant_id
            AND report.id = report_authenticity_replay.report_id
            AND report.authenticity_effective_disposition = 'include'
        )
      RETURNING tenant_id, report_id, claim_token
    `,
    params: [claimToken, claimTimestamp, tenantId, reportId],
  });
  if (claims.length === 0) return null;
  if (
    claims.length !== 1 ||
    claims[0]?.tenant_id !== tenantId ||
    claims[0].report_id !== reportId ||
    claims[0].claim_token !== claimToken
  ) {
    throw new Error("Stored authenticity replay claim crossed its boundary.");
  }
  const rows = await all<Record<string, unknown>>({
    sql: `
      SELECT
        report.tenant_id, report.id AS report_id, report.report_type,
        report.policy_domain, COALESCE(report.reporter_org, '') AS reporter_org,
        report.received_at, report.period_start, report.period_end,
        detail.source_ip, detail.disposition, detail.dkim_evaluated,
        detail.spf_evaluated, '' AS provider_key,
        CASE
          WHEN detail.count IS NULL THEN NULL
          ELSE ${messageCountSql("detail.count")}
        END AS message_count, detail.envelope_to
      FROM report_authenticity_replay AS replay
      INNER JOIN report
        ON report.tenant_id = replay.tenant_id
       AND report.id = replay.report_id
      LEFT JOIN dmarc_row AS detail
        ON detail.tenant_id = report.tenant_id
       AND detail.report_id = report.id
      WHERE replay.tenant_id = ? AND replay.report_id = ?
        AND replay.state = 'in-flight'
        AND replay.claim_token = ?
        AND report.authenticity_effective_disposition = 'include'
      ORDER BY detail.id
    `,
    params: [tenantId, reportId, claimToken],
  });
  const firstRow = rows[0];
  if (firstRow === undefined) {
    await releaseEmptyAuthenticityReplayClaim(all, tenantId, reportId, claimToken, claimTimestamp);
    return null;
  }
  const report = replayReportFromRow(firstRow, tenantId, reportId);
  const points: RollupPoint[] = [];
  const details: AuthenticityReplayDetailRow[] = [];
  for (const row of rows) {
    if (row.source_ip === null) {
      validateEmptyReplayRow(row, tenantId, reportId);
      continue;
    }
    const point = replayPointFromRow(row, tenantId, reportId);
    points.push(point);
    details.push({
      sourceIp: point.sourceIp,
      count: point.messageCount,
      dkimEvaluated: point.dkimEvaluated,
      spfEvaluated: point.spfEvaluated,
      envelopeTo: optionalReplayString(row.envelope_to),
    });
  }
  return {
    claimToken,
    points,
    report,
    details,
  };
}

export async function finishAuthenticityReplay(
  database: ReportDatabase,
  tenantId: string,
  reportId: number,
  outcome:
    | {
        readonly state: "completed";
        readonly claimToken: string;
        readonly updatedAt: string;
      }
    | {
        readonly state: "failed";
        readonly claimToken: string;
        readonly failureDetail: string;
        readonly updatedAt: string;
      },
): Promise<void> {
  if (database.all === undefined) {
    throw new Error("Atomic authenticity replay completion is required.");
  }
  const claimToken = outcome.claimToken.trim();
  if (claimToken === "") {
    throw new Error("An authenticity replay completion requires a claim token.");
  }
  const failureDetail = outcome.state === "failed" ? outcome.failureDetail.trim() : null;
  if (outcome.state === "failed" && failureDetail === "") {
    throw new Error("A failed authenticity replay requires failure detail.");
  }
  const finished = await database.all<Record<string, unknown>>({
    sql: `
        UPDATE report_authenticity_replay
        SET state = ?, failure_detail = ?, claim_token = NULL, updated_at = ?
        WHERE tenant_id = ? AND report_id = ?
          AND state = 'in-flight' AND claim_token = ?
        RETURNING tenant_id, report_id
      `,
    params: [
      outcome.state,
      failureDetail?.slice(0, 500) ?? null,
      outcome.updatedAt,
      tenantId,
      reportId,
      claimToken,
    ],
  });
  if (
    finished.length !== 1 ||
    finished[0]?.tenant_id !== tenantId ||
    finished[0].report_id !== reportId
  ) {
    throw new Error("Authenticity replay claim was lost or cancelled.");
  }
}

export async function releaseAuthenticityReplayClaim(
  database: ReportDatabase,
  tenantId: string,
  reportId: number,
  claimToken: string,
  releasedAt: string,
): Promise<boolean> {
  if (database.all === undefined) {
    throw new Error("Atomic authenticity replay release is required.");
  }
  const released = await database.all<Record<string, unknown>>({
    sql: `
      UPDATE report_authenticity_replay
      SET state = 'pending', failure_detail = NULL, claim_token = NULL,
          updated_at = ?
      WHERE tenant_id = ? AND report_id = ?
        AND state = 'in-flight' AND claim_token = ?
      RETURNING tenant_id, report_id
    `,
    params: [releasedAt, tenantId, reportId, claimToken],
  });
  if (released.length === 0) return false;
  if (
    released.length !== 1 ||
    released[0]?.tenant_id !== tenantId ||
    released[0].report_id !== reportId
  ) {
    throw new Error("Released authenticity replay crossed its boundary.");
  }
  return true;
}

export async function isAuthenticityReplayClaimActive(
  database: ReportDatabase,
  tenantId: string,
  reportId: number,
  claimToken: string,
): Promise<boolean> {
  if (database.all === undefined) {
    throw new Error("Authenticity replay claim verification is required.");
  }
  const rows = await database.all<Record<string, unknown>>({
    sql: `
      SELECT replay.tenant_id, replay.report_id
      FROM report_authenticity_replay AS replay
      INNER JOIN report
        ON report.tenant_id = replay.tenant_id
       AND report.id = replay.report_id
      WHERE replay.tenant_id = ? AND replay.report_id = ?
        AND replay.state = 'in-flight' AND replay.claim_token = ?
        AND report.authenticity_effective_disposition = 'include'
    `,
    params: [tenantId, reportId, claimToken],
  });
  if (rows.length === 0) return false;
  if (rows.length !== 1 || rows[0]?.tenant_id !== tenantId || rows[0].report_id !== reportId) {
    throw new Error("Stored authenticity replay claim crossed its boundary.");
  }
  return true;
}

async function releaseEmptyAuthenticityReplayClaim(
  all: NonNullable<ReportDatabase["all"]>,
  tenantId: string,
  reportId: number,
  claimToken: string,
  updatedAt: string,
): Promise<void> {
  await all({
    sql: `
      UPDATE report_authenticity_replay
      SET state = 'failed', failure_detail = ?, claim_token = NULL, updated_at = ?
      WHERE tenant_id = ? AND report_id = ?
        AND state = 'in-flight' AND claim_token = ?
      RETURNING tenant_id, report_id
    `,
    params: [
      "Replay claim could not load stored aggregate detail.",
      updatedAt,
      tenantId,
      reportId,
      claimToken,
    ],
  });
}

function replayReportFromRow(
  row: Record<string, unknown>,
  tenantId: string,
  reportId: number,
): AuthenticityReplayReportMetadata {
  if (row.tenant_id !== tenantId || row.report_id !== reportId) {
    throw new Error("Stored authenticity replay crossed its tenant boundary.");
  }
  if (reportTypeValue(row.report_type) !== "dmarc-aggregate") {
    throw new Error("Only aggregate reports can be replayed into DMARC rollups.");
  }
  const reporterOrg = optionalReplayString(row.reporter_org);
  return {
    policyDomain: requiredString(row.policy_domain),
    reporterOrg,
    receivedAt: requiredString(row.received_at),
    periodStart: requiredNumber(row.period_start),
    periodEnd: requiredNumber(row.period_end),
  };
}

function optionalReplayString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new Error("Stored report authenticity row is invalid.");
  }
  return value === "" ? null : value;
}

function replayPointFromRow(
  row: Record<string, unknown>,
  tenantId: string,
  reportId: number,
): RollupPoint {
  if (row.tenant_id !== tenantId || row.report_id !== reportId) {
    throw new Error("Stored authenticity replay crossed its tenant boundary.");
  }
  const reportType = reportTypeValue(row.report_type);
  if (reportType !== "dmarc-aggregate") {
    throw new Error("Only aggregate reports can be replayed into DMARC rollups.");
  }
  return {
    tenantId,
    reportType,
    policyDomain: requiredString(row.policy_domain),
    sourceIp: requiredString(row.source_ip),
    disposition: requiredString(row.disposition),
    dkimEvaluated: requiredString(row.dkim_evaluated),
    spfEvaluated: requiredString(row.spf_evaluated),
    reporterOrg: typeof row.reporter_org === "string" ? row.reporter_org : "",
    providerKey: typeof row.provider_key === "string" ? row.provider_key : "",
    messageCount: requiredNumber(row.message_count),
  };
}

function validateEmptyReplayRow(
  row: Record<string, unknown>,
  tenantId: string,
  reportId: number,
): readonly RollupPoint[] {
  if (row.tenant_id !== tenantId || row.report_id !== reportId) {
    throw new Error("Stored authenticity replay crossed its tenant boundary.");
  }
  if (reportTypeValue(row.report_type) !== "dmarc-aggregate") {
    throw new Error("Only aggregate reports can be replayed into DMARC rollups.");
  }
  return [];
}

export function createD1ReportAuthenticityOverrideStore(
  database: TenantDatabase,
): ReportAuthenticityOverrideStore {
  return {
    async apply(
      mutation: ReportAuthenticityOverrideMutation,
    ): Promise<ReportAuthenticityOverrideMutationResult> {
      const tenantId = mutation.tenantId.trim();
      if (tenantId === "") throw new Error("Tenant ID is required.");
      const targetSql = `
        SELECT
          r.tenant_id, r.id, r.report_type, r.r2_key,
          r.authenticity_excluded_by_default,
          r.authenticity_effective_disposition,
          replay.state AS replay_state
        FROM report AS r
        LEFT JOIN report_authenticity_replay AS replay
          ON replay.tenant_id = r.tenant_id AND replay.report_id = r.id
        WHERE r.tenant_id = ? AND r.id = ?
      `;
      assertTenantScopedSql(targetSql);
      const value = await database.prepare(targetSql).bind(tenantId, mutation.reportId).first();
      if (value === null) return { status: "not-found" };
      const row = record(value);
      if (row.tenant_id !== tenantId) return { status: "not-found" };
      const excludedByDefault = booleanInteger(row.authenticity_excluded_by_default);
      const currentDisposition = disposition(row.authenticity_effective_disposition);
      if (excludedByDefault === null || currentDisposition === null) {
        return { status: "unavailable" };
      }
      const defaultDisposition = excludedByDefault ? "exclude" : "include";
      const nextDisposition =
        mutation.decision === "clear" ? defaultDisposition : mutation.decision;
      const replayState = nullableReplayState(row.replay_state);
      const replayRequired = nextDisposition === "include" && defaultDisposition === "exclude";
      const needsReplay = replayRequired && (replayState === null || replayState === "failed");
      const shouldQueueReplay =
        replayRequired &&
        (replayState === null || replayState === "pending" || replayState === "failed");
      const statements: TenantStatement[] = [];
      const appendSql = `
        INSERT INTO report_authenticity_override (
          tenant_id, report_id, override_id, decision, reason, actor, at,
          commit_order
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, COALESCE(MAX(history.commit_order), 0) + 1
        FROM report AS guarded_report
        LEFT JOIN report_authenticity_override AS history
          ON history.tenant_id = guarded_report.tenant_id
         AND history.report_id = guarded_report.id
        WHERE guarded_report.tenant_id = ? AND guarded_report.id = ?
          AND guarded_report.authenticity_effective_disposition = ?
        GROUP BY guarded_report.tenant_id, guarded_report.id
      `;
      const updateSql = `
        UPDATE report
        SET authenticity_effective_disposition = ?
        WHERE tenant_id = ? AND id = ?
          AND authenticity_effective_disposition = ?
        RETURNING id
      `;
      assertTenantScopedSql(appendSql);
      assertTenantScopedSql(updateSql);
      statements.push(
        database
          .prepare(appendSql)
          .bind(
            tenantId,
            mutation.reportId,
            mutation.overrideId,
            mutation.decision,
            mutation.reason,
            mutation.actor,
            mutation.at,
            tenantId,
            mutation.reportId,
            currentDisposition,
          ),
      );
      if (needsReplay) {
        const pendingSql = `
          INSERT INTO report_authenticity_replay (
            tenant_id, report_id, state, failure_detail, claim_token, updated_at
          )
          SELECT ?, ?, 'pending', NULL, NULL, ?
          FROM report
          WHERE tenant_id = ? AND id = ?
            AND authenticity_effective_disposition = ?
          ON CONFLICT (tenant_id, report_id) DO UPDATE SET
            state = 'pending', failure_detail = NULL, claim_token = NULL,
            updated_at = excluded.updated_at
          WHERE report_authenticity_replay.state = 'failed'
        `;
        assertTenantScopedSql(pendingSql);
        statements.push(
          database
            .prepare(pendingSql)
            .bind(
              tenantId,
              mutation.reportId,
              mutation.at,
              tenantId,
              mutation.reportId,
              currentDisposition,
            ),
        );
      } else if (
        nextDisposition === "exclude" &&
        (replayState === "pending" || replayState === "in-flight")
      ) {
        const cancelSql = `
          UPDATE report_authenticity_replay
          SET state = 'failed', failure_detail = ?, claim_token = NULL,
            updated_at = ?
          WHERE tenant_id = ? AND report_id = ?
            AND state IN ('pending', 'in-flight')
            AND EXISTS (
              SELECT 1 FROM report
              WHERE report.tenant_id = report_authenticity_replay.tenant_id
                AND report.id = report_authenticity_replay.report_id
                AND report.authenticity_effective_disposition = ?
            )
        `;
        assertTenantScopedSql(cancelSql);
        statements.push(
          database
            .prepare(cancelSql)
            .bind(
              "Replay cancelled by an effective exclusion.",
              mutation.at,
              tenantId,
              mutation.reportId,
              currentDisposition,
            ),
        );
      }
      statements.push(
        database
          .prepare(updateSql)
          .bind(nextDisposition, tenantId, mutation.reportId, currentDisposition),
      );
      if (database.batch === undefined) {
        throw new Error("Atomic D1 batch support is required.");
      }
      const results = await database.batch(statements);
      const appendChanges = statementChanges(results[0]);
      const dispositionChanges = statementChanges(results.at(-1));
      if (appendChanges === 0 && dispositionChanges === 0) {
        return { status: "conflict" };
      }
      if (appendChanges !== 1 || dispositionChanges !== 1) {
        throw new Error("Atomic authenticity override guard was inconsistent.");
      }
      const reportType = reportTypeValue(row.report_type);
      return {
        status: "applied",
        replayReference: shouldQueueReplay
          ? {
              tenantId,
              r2Key: requiredString(row.r2_key),
              reportType,
            }
          : null,
      };
    },
  };
}

function historyReportFromRow(row: Record<string, unknown>): AuthenticityHistoryReport {
  const source = requiredString(row.authenticity_provenance_source);
  if (source !== "arc-sealed-receipt" && source !== "operator-upload") {
    throw new Error("Stored report authenticity provenance is invalid.");
  }
  const provenance: ReportAuthenticationProvenance = {
    source,
    sourceEventId: nullableString(row.authenticity_source_event_id),
    observedAt: requiredString(row.authenticity_provenance_observed_at),
  };
  if (source === "operator-upload" && provenance.sourceEventId !== null) {
    throw new Error("Stored report authenticity provenance is partial.");
  }
  const disposition = requiredString(row.authenticity_effective_disposition);
  if (disposition !== "include" && disposition !== "exclude") {
    throw new Error("Stored report authenticity disposition is invalid.");
  }
  return {
    reportType: requiredString(row.report_type),
    reporterEmail: requiredString(row.reporter_email),
    externalReportId: requiredString(row.external_report_id),
    policyDomain: requiredString(row.policy_domain),
    envelopeFrom: nullableString(row.authenticity_envelope_from),
    periodStart: requiredNumber(row.period_start),
    periodEnd: requiredNumber(row.period_end),
    receivedAt: requiredString(row.received_at),
    volume: requiredNumber(row.volume),
    provenance,
    effectiveDisposition: disposition,
  };
}

function emailDomain(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  const separator = normalized.lastIndexOf("@");
  if (separator <= 0 || separator !== normalized.indexOf("@")) return null;
  const domain = normalizeDomain(normalized.slice(separator + 1));
  return domain === "" ? null : domain;
}

function normalizeDomain(value: string): string {
  const normalized = value.trim().toLowerCase();
  let end = normalized.length;
  while (end > 0 && normalized.charCodeAt(end - 1) === 0x2e) {
    end -= 1;
  }
  return normalized.slice(0, end);
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || value === "") {
    throw new Error("Stored report authenticity row is incomplete.");
  }
  return value;
}

function nullableString(value: unknown): string | null {
  if (value === null) return null;
  return requiredString(value);
}

function requiredNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("Stored report authenticity row is incomplete.");
  }
  return value;
}

function requiredPositiveInteger(value: unknown): number {
  const parsed = requiredNumber(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error("Stored report authenticity row is incomplete.");
  }
  return parsed;
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Stored report authenticity row is invalid.");
  }
  return value as Record<string, unknown>;
}

function booleanInteger(value: unknown): boolean | null {
  return value === 0 ? false : value === 1 ? true : null;
}

function disposition(value: unknown): "include" | "exclude" | null {
  return value === "include" || value === "exclude" ? value : null;
}

function nullableReplayState(
  value: unknown,
): "pending" | "in-flight" | "completed" | "failed" | null {
  if (value === null) return null;
  if (value === "pending" || value === "in-flight" || value === "completed" || value === "failed") {
    return value;
  }
  throw new Error("Stored report authenticity replay state is invalid.");
}

function statementChanges(value: unknown): number {
  const result = record(value);
  if (Array.isArray(result.results) && result.results.length > 0) return result.results.length;
  const direct = result.changes;
  const meta =
    result.meta !== null && typeof result.meta === "object" && !Array.isArray(result.meta)
      ? (result.meta as Record<string, unknown>)
      : null;
  const changes = direct ?? meta?.changes;
  if (typeof changes !== "number" || !Number.isSafeInteger(changes)) {
    throw new Error("D1 batch result did not report statement changes.");
  }
  return changes;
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
