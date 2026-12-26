import { messageCountSql, messageTotalSql } from "../../data/message-counts";
import { replaceClassificationOverrideTag } from "../../enrichment/classification-tags";
import type { ReportInclusionMessageCounts, ReportInclusionOrigin } from "../../shared/types";
import {
  EFFECTIVE_SOURCE_DECIDED_AT,
  EFFECTIVE_SOURCE_DECIDED_BY,
  EFFECTIVE_SOURCE_DECISION,
  type StoredSourceDecision,
  sourceDecisionFromStored,
  sourceDecisionJoins,
  storedSourceDecision,
} from "./effective-decision";
import {
  assessForwarding,
  type ForwardingAssessment,
  type ForwardingVerdict,
  presentOverrideReason,
  type SourceAuthResult,
  type SourceDecision,
  type SourceDecisionHistoryEntry,
  type SourceDecisionMutationResult,
  type SourceDecisionRecord,
  type SourceDrilldownData,
  type SourceEnrichment,
  type SourceHistoryPoint,
  type SourceInventoryItem,
  type SourceLabel,
  type SourceSelectorObservation,
} from "./model";

export interface SourceQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface SourceDatabase {
  first<T>(query: SourceQuery): Promise<T | null>;
  all<T>(query: SourceQuery): Promise<readonly T[]>;
  run(query: SourceQuery): Promise<void>;
  batch?(queries: readonly SourceQuery[]): Promise<readonly SourceBatchResult[]>;
}

export interface SourceBatchResult {
  readonly changes: number;
}

interface DecisionRow {
  readonly tenant_id: string;
  readonly source_ip: string;
  readonly decision: StoredSourceDecision;
  readonly tags: string;
  readonly note: string | null;
  readonly muted_until: string | null;
  readonly forwarding_verdict: ForwardingVerdict | null;
  readonly decided_at: string;
  readonly decided_by: string;
}

interface EffectiveDecisionRow {
  readonly tenant_id: string;
  readonly decision: SourceDecision;
  readonly decided_at: string | null;
  readonly decided_by: string | null;
}

interface DecisionHistoryRow {
  readonly tenant_id: string;
  readonly source_ip: string;
  readonly at: string;
  readonly by_identity: string;
  readonly from_decision: StoredSourceDecision;
  readonly to_decision: StoredSourceDecision;
  readonly tags_added: string;
  readonly tags_removed: string;
  readonly note_changed: 0 | 1;
  readonly muted_until: string | null;
  readonly forwarding_verdict: ForwardingVerdict | null;
}

interface SourceRow {
  readonly tenant_id: string;
  readonly ip: string;
  readonly ptr: string | null;
  readonly fcrdns_ok: 0 | 1 | null;
  readonly asn: number | null;
  readonly as_org: string | null;
  readonly provider_key: string | null;
  readonly classification: string | null;
  readonly first_seen: string;
  readonly last_seen: string;
}

interface HistoryRow {
  readonly tenant_id: string;
  readonly row_id: number;
  readonly report_id: number;
  readonly policy_domain: string;
  readonly period_start: number;
  readonly period_end: number;
  readonly message_count: number;
  readonly disposition: string;
  readonly dkim_evaluated: string;
  readonly spf_evaluated: string;
  readonly inclusion_origin?: ReportInclusionOrigin;
}

interface DkimRow {
  readonly tenant_id: string;
  readonly row_id: number;
  readonly domain: string;
  readonly selector: string | null;
  readonly result: string;
  readonly human_result: string | null;
  readonly period_start: number;
  readonly period_end: number;
}

interface SpfRow {
  readonly tenant_id: string;
  readonly row_id: number;
  readonly domain: string;
  readonly scope: string;
  readonly result: string;
}

interface OverrideRow {
  readonly tenant_id: string;
  readonly row_id: number;
  readonly reason_type: string;
  readonly comment: string | null;
}

interface LabelRow {
  readonly tenant_id: string;
  readonly label: string;
  readonly note: string | null;
  readonly is_approved: 0 | 1;
  readonly created_at: string;
  readonly updated_at: string;
}

interface InventoryRow extends SourceRow {
  readonly message_count: number;
  readonly authentically_included_messages?: number;
  readonly operator_included_messages?: number;
  readonly unassessed_messages?: number;
}

const MAX_SOURCE_DETAIL_ROWS = 100;

export interface SourceDrilldownResult {
  readonly data: SourceDrilldownData;
  readonly forwarding: ForwardingAssessment;
}

export interface SourceInventoryResult {
  readonly sources: readonly SourceInventoryItem[];
  readonly truncated: boolean;
}

export interface SourceObservationPageQuery {
  readonly limit: number;
  readonly after?: {
    readonly periodEnd: number;
    readonly rowId: number;
  };
}

export interface SourceObservationPage {
  readonly observations: readonly SourceHistoryPoint[];
  readonly next: {
    readonly periodEnd: number;
    readonly rowId: number;
  } | null;
}

export interface SourceLabelWrite {
  readonly tenantId: string;
  readonly sourceIp: string;
  readonly label: string;
  readonly note: string | null;
  readonly isApproved: boolean;
  readonly updatedAt: string;
}

export interface SourceDecisionPatch {
  readonly decision?: SourceDecision;
  readonly tags?: readonly string[];
  readonly note?: string | null;
  readonly mutedUntil?: string | null;
  readonly forwardingVerdict?: ForwardingVerdict | null;
}

export interface SourceDecisionWrite extends SourceDecisionPatch {
  readonly tenantId: string;
  readonly sourceIp: string;
  readonly decidedAt: string;
  readonly decidedBy: string;
}

export function createD1SourceDatabase(database: D1Database): SourceDatabase {
  return {
    async first<T>(query: SourceQuery): Promise<T | null> {
      return database
        .prepare(query.sql)
        .bind(...query.params)
        .first<T>();
    },
    async all<T>(query: SourceQuery): Promise<readonly T[]> {
      const result = await database
        .prepare(query.sql)
        .bind(...query.params)
        .all<T>();
      return result.results;
    },
    async run(query: SourceQuery): Promise<void> {
      await database
        .prepare(query.sql)
        .bind(...query.params)
        .run();
    },
    async batch(queries: readonly SourceQuery[]): Promise<readonly SourceBatchResult[]> {
      const results = await database.batch(
        queries.map((query) => database.prepare(query.sql).bind(...query.params)),
      );
      return results.map((result) => ({ changes: result.meta.changes }));
    },
  };
}

/** The address record with the decision that applies to it, its own or its named source's. */
export async function loadSourceDecision(
  database: SourceDatabase,
  tenantId: string,
  sourceIp: string,
): Promise<SourceDecisionRecord | null> {
  const stored = await loadStoredSourceDecision(database, tenantId, sourceIp);
  return stored === null ? null : withNamedSourceDecision(database, tenantId, stored);
}

async function withNamedSourceDecision(
  database: SourceDatabase,
  tenantId: string,
  stored: SourceDecisionRecord,
): Promise<SourceDecisionRecord> {
  if (stored.decision !== "uncategorized") return stored;
  const row = await database.first<EffectiveDecisionRow>({
    sql: `
      SELECT source.tenant_id, ${EFFECTIVE_SOURCE_DECISION} AS decision,
             ${EFFECTIVE_SOURCE_DECIDED_AT} AS decided_at,
             ${EFFECTIVE_SOURCE_DECIDED_BY} AS decided_by
      FROM source
      ${sourceDecisionJoins("source.tenant_id", "source.ip")}
      WHERE source.tenant_id = ? AND source.ip = ?
    `,
    params: requiredScope(tenantId, stored.sourceIp),
  });
  if (row === null) return stored;
  assertTenant(row.tenant_id, tenantId);
  const decision = checkedDecision(row.decision);
  if (decision === "uncategorized") return stored;
  return Object.freeze({
    ...stored,
    decision,
    decidedAt: canonicalOptionalTimestamp(row.decided_at, "decision timestamp"),
    decidedBy: row.decided_by,
  });
}

/** Writes start from this row, so an inherited decision is never copied into it. */
async function loadStoredSourceDecision(
  database: SourceDatabase,
  tenantId: string,
  sourceIp: string,
): Promise<SourceDecisionRecord | null> {
  const scope = requiredScope(tenantId, sourceIp);
  const source = await database.first<{ readonly tenant_id: string }>({
    sql: "SELECT tenant_id FROM source WHERE tenant_id = ? AND ip = ?",
    params: scope,
  });
  if (source === null) return null;
  assertTenant(source.tenant_id, tenantId);
  const row = await database.first<DecisionRow>({
    sql: `
      SELECT tenant_id, source_ip, decision, tags, note, muted_until,
             forwarding_verdict, decided_at, decided_by
      FROM source_decision
      WHERE tenant_id = ? AND source_ip = ?
    `,
    params: scope,
  });
  if (row === null) return untouchedDecision(sourceIp);
  assertTenant(row.tenant_id, tenantId);
  return decisionFromRow(row);
}

export async function loadSourceDecisionHistory(
  database: SourceDatabase,
  tenantId: string,
  sourceIp: string,
  limit: number,
): Promise<readonly SourceDecisionHistoryEntry[] | null> {
  const scope = requiredScope(tenantId, sourceIp);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Source decision history limit is invalid.");
  }
  const source = await database.first<{ readonly tenant_id: string }>({
    sql: "SELECT tenant_id FROM source WHERE tenant_id = ? AND ip = ?",
    params: scope,
  });
  if (source === null) return null;
  assertTenant(source.tenant_id, tenantId);
  const rows = await database.all<DecisionHistoryRow>({
    sql: `
      SELECT tenant_id, source_ip, at, by_identity, from_decision, to_decision,
             tags_added, tags_removed, note_changed, muted_until,
             forwarding_verdict
      FROM source_decision_history
      WHERE tenant_id = ? AND source_ip = ?
      ORDER BY at DESC, id DESC
      LIMIT ?
    `,
    params: [...scope, limit],
  });
  assertRowsTenant(rows, tenantId);
  return Object.freeze(rows.map(historyFromRow));
}

export async function applySourceDecision(
  database: SourceDatabase,
  write: SourceDecisionWrite,
): Promise<SourceDecisionMutationResult | null> {
  const scope = requiredScope(write.tenantId, write.sourceIp);
  const decidedAt = canonicalTimestamp(write.decidedAt, "decision timestamp");
  const decidedBy = requiredText(write.decidedBy, "decision identity");
  if (database.batch === undefined) {
    throw new Error("Source decision storage requires atomic batch support.");
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await loadStoredSourceDecision(database, write.tenantId, write.sourceIp);
    if (current === null) return null;
    const next = mergeDecision(current, write, decidedAt, decidedBy);
    const tagsAdded = next.tags.filter((tag) => !current.tags.includes(tag));
    const tagsRemoved = current.tags.filter((tag) => !next.tags.includes(tag));
    const results = await database.batch([
      decisionCompareAndSwap(scope, current, next),
      {
        sql: `
          INSERT INTO source_decision_history (
            tenant_id, source_ip, at, by_identity, from_decision, to_decision,
            tags_added, tags_removed, note_changed, muted_until,
            forwarding_verdict
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE changes() = 1
        `,
        params: [
          ...scope,
          decidedAt,
          decidedBy,
          storedSourceDecision(current.decision),
          storedSourceDecision(next.decision),
          JSON.stringify(tagsAdded),
          JSON.stringify(tagsRemoved),
          current.note === next.note ? 0 : 1,
          next.mutedUntil,
          next.forwardingVerdict,
        ],
      },
    ]);
    if (results[0]?.changes !== 1 || results[1]?.changes !== 1) continue;
    const history = await loadSourceDecisionHistory(database, write.tenantId, write.sourceIp, 100);
    if (history === null) {
      throw new Error("Source disappeared after its decision was stored.");
    }
    const decision = await withNamedSourceDecision(database, write.tenantId, next);
    return Object.freeze({ decision, history });
  }
  throw new Error("Source decision changed concurrently; retry the request.");
}

export async function saveSourceLabel(
  database: SourceDatabase,
  write: SourceLabelWrite,
): Promise<void> {
  const [tenant, sourceIp] = requiredScope(write.tenantId, write.sourceIp);
  const label = write.label.trim();
  const updatedAt = write.updatedAt.trim();
  if (label === "" || updatedAt === "") {
    throw new Error("Source label requires a label and update timestamp.");
  }

  await database.run({
    sql: `
      INSERT INTO source_label (
        tenant_id, source_ip, label, note, is_approved, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (tenant_id, source_ip, label) DO UPDATE SET
        note = excluded.note,
        is_approved = excluded.is_approved,
        updated_at = excluded.updated_at
    `,
    params: [tenant, sourceIp, label, write.note, write.isApproved ? 1 : 0, updatedAt, updatedAt],
  });
}

export async function loadSourceInventory(
  database: SourceDatabase,
  tenantId: string,
): Promise<SourceInventoryResult> {
  const tenant = requiredTenant(tenantId);
  const rows = await database.all<InventoryRow>({
    sql: `
      SELECT
        source.tenant_id, source.ip, source.ptr, source.fcrdns_ok,
        source.asn, source.as_org, source.provider_key,
        source.classification, source.first_seen, source.last_seen,
        ${messageTotalSql(`CASE WHEN report.id IS NOT NULL AND (
            latest_override.decision = 'include'
            OR ((latest_override.decision IS NULL OR latest_override.decision = 'clear') AND (
              report.authenticity_effective_disposition IS NULL
              OR report.authenticity_effective_disposition = 'include'
            ))
          ) THEN row.count ELSE 0 END`)} AS message_count,
        ${messageTotalSql(`CASE
          WHEN report.authenticity_effective_disposition = 'include'
            AND (latest_override.decision IS NULL OR latest_override.decision = 'clear')
          THEN row.count ELSE 0 END`)} AS authentically_included_messages,
        ${messageTotalSql(`CASE
          WHEN latest_override.decision = 'include'
          THEN row.count ELSE 0 END`)} AS operator_included_messages,
        ${messageTotalSql(`CASE
          WHEN report.id IS NOT NULL
            AND report.authenticity_effective_disposition IS NULL
            AND (latest_override.decision IS NULL OR latest_override.decision = 'clear')
          THEN row.count ELSE 0 END`)} AS unassessed_messages
      FROM source
      LEFT JOIN dmarc_row AS row
        ON row.tenant_id = source.tenant_id
       AND row.source_ip = source.ip
      LEFT JOIN report
        ON report.tenant_id = row.tenant_id
       AND report.id = row.report_id
      LEFT JOIN report_authenticity_override AS latest_override
        ON latest_override.tenant_id = report.tenant_id
       AND latest_override.report_id = report.id
       AND latest_override.commit_order = (
         SELECT MAX(candidate.commit_order)
         FROM report_authenticity_override AS candidate
         WHERE candidate.tenant_id = report.tenant_id
           AND candidate.report_id = report.id
       )
      WHERE source.tenant_id = ?
      GROUP BY
        source.tenant_id, source.ip, source.ptr, source.fcrdns_ok,
        source.asn, source.as_org, source.provider_key,
        source.classification, source.first_seen, source.last_seen
      ORDER BY message_count DESC, source.last_seen DESC, source.ip
      LIMIT 101
    `,
    params: [tenant],
  });
  assertRowsTenant(rows, tenant);
  const boundedInventory = boundedRows(rows);

  return Object.freeze({
    sources: Object.freeze(
      boundedInventory.rows.map((row) => {
        const authenticityOrigins = originCountsFromRow(row);
        return Object.freeze({
          ...sourceFromRow(row),
          messageCount: row.message_count,
          ...(authenticityOrigins === undefined ? {} : { authenticityOrigins }),
        });
      }),
    ),
    truncated: boundedInventory.truncated,
  });
}

export async function loadSourceDrilldown(
  database: SourceDatabase,
  tenantId: string,
  sourceIp: string,
): Promise<SourceDrilldownResult | null> {
  const scope = requiredScope(tenantId, sourceIp);
  const source = await database.first<SourceRow>({
    sql: `
      SELECT
        tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key,
        classification, first_seen, last_seen
      FROM source
      WHERE tenant_id = ? AND ip = ?
    `,
    params: scope,
  });
  if (source === null) return null;
  assertTenant(source.tenant_id, tenantId);

  // These reads are deliberately sequential. Each D1 operation occupies one of
  // the Worker's six available external connections while it is pending.
  const historyRows = await database.all<HistoryRow>({
    sql: `
      SELECT
        row.tenant_id, row.id AS row_id, row.report_id,
        report.policy_domain, report.period_start, report.period_end,
        ${messageCountSql("row.count")} AS message_count, row.disposition,
        row.dkim_evaluated, row.spf_evaluated,
        CASE
          WHEN report.authenticity_effective_disposition IS NULL THEN 'unassessed'
          WHEN latest_override.decision = 'include' THEN 'operator-included'
          ELSE 'authentically-included'
        END AS inclusion_origin
      FROM dmarc_row AS row
      INNER JOIN report
        ON report.tenant_id = row.tenant_id
       AND report.id = row.report_id
      LEFT JOIN report_authenticity_override AS latest_override
        ON latest_override.tenant_id = report.tenant_id
       AND latest_override.report_id = report.id
       AND latest_override.commit_order = (
         SELECT MAX(candidate.commit_order)
         FROM report_authenticity_override AS candidate
         WHERE candidate.tenant_id = report.tenant_id
           AND candidate.report_id = report.id
       )
      WHERE row.tenant_id = ? AND row.source_ip = ?
        AND (report.authenticity_effective_disposition IS NULL
          OR report.authenticity_effective_disposition = 'include')
      ORDER BY report.period_end DESC, row.id DESC
      LIMIT 101
    `,
    params: scope,
  });
  const dkimRows = await database.all<DkimRow>({
    sql: `
      SELECT
        auth.tenant_id, auth.dmarc_row_id AS row_id,
        auth.domain, auth.selector, auth.result, auth.human_result,
        report.period_start, report.period_end
      FROM dmarc_auth_dkim AS auth
      INNER JOIN dmarc_row AS row
        ON row.tenant_id = auth.tenant_id
       AND row.id = auth.dmarc_row_id
      INNER JOIN report
        ON report.tenant_id = row.tenant_id
       AND report.id = row.report_id
      WHERE auth.tenant_id = ? AND row.source_ip = ?
        AND (report.authenticity_effective_disposition IS NULL
          OR report.authenticity_effective_disposition = 'include')
      ORDER BY report.period_end DESC, auth.domain, auth.selector
      LIMIT 101
    `,
    params: scope,
  });
  const spfRows = await database.all<SpfRow>({
    sql: `
      SELECT
        auth.tenant_id, auth.dmarc_row_id AS row_id,
        auth.domain, auth.scope, auth.result
      FROM dmarc_auth_spf AS auth
      INNER JOIN dmarc_row AS row
        ON row.tenant_id = auth.tenant_id
       AND row.id = auth.dmarc_row_id
      INNER JOIN report
        ON report.tenant_id = row.tenant_id
       AND report.id = row.report_id
      WHERE auth.tenant_id = ? AND row.source_ip = ?
        AND (report.authenticity_effective_disposition IS NULL
          OR report.authenticity_effective_disposition = 'include')
      ORDER BY row.id DESC, auth.domain, auth.scope
      LIMIT 101
    `,
    params: scope,
  });
  const overrideRows = await database.all<OverrideRow>({
    sql: `
      SELECT
        override.tenant_id, override.dmarc_row_id AS row_id,
        override.reason_type, override.comment
      FROM dmarc_override AS override
      INNER JOIN dmarc_row AS row
        ON row.tenant_id = override.tenant_id
       AND row.id = override.dmarc_row_id
      WHERE override.tenant_id = ? AND row.source_ip = ?
      ORDER BY row.id DESC, override.reason_type
      LIMIT 101
    `,
    params: scope,
  });
  const labelRows = await database.all<LabelRow>({
    sql: `
      SELECT tenant_id, label, note, is_approved, created_at, updated_at
      FROM source_label
      WHERE tenant_id = ? AND source_ip = ?
      ORDER BY updated_at DESC, label
      LIMIT 101
    `,
    params: scope,
  });

  assertRowsTenant(historyRows, tenantId);
  assertRowsTenant(dkimRows, tenantId);
  assertRowsTenant(spfRows, tenantId);
  assertRowsTenant(overrideRows, tenantId);
  assertRowsTenant(labelRows, tenantId);

  const boundedHistory = boundedRows(historyRows);
  const boundedDkim = boundedRows(dkimRows);
  const boundedSpf = boundedRows(spfRows);
  const boundedOverrides = boundedRows(overrideRows);
  const boundedLabels = boundedRows(labelRows);

  const dkimByRow = groupByRow(
    boundedDkim.rows,
    (row): SourceAuthResult => ({
      domain: row.domain,
      selector: normalizedOptional(row.selector),
      scope: null,
      result: row.result,
      humanResult: row.human_result,
    }),
  );
  const spfByRow = groupByRow(
    boundedSpf.rows,
    (row): SourceAuthResult => ({
      domain: row.domain,
      selector: null,
      scope: row.scope,
      result: row.result,
      humanResult: null,
    }),
  );
  const overridesByRow = groupByRow(boundedOverrides.rows, (row) =>
    presentOverrideReason(row.reason_type, row.comment),
  );

  const history = Object.freeze(
    boundedHistory.rows.map(
      (row): SourceHistoryPoint =>
        Object.freeze({
          rowId: row.row_id,
          reportId: row.report_id,
          policyDomain: row.policy_domain,
          periodStart: row.period_start,
          periodEnd: row.period_end,
          messageCount: row.message_count,
          disposition: row.disposition,
          dkimEvaluated: row.dkim_evaluated,
          spfEvaluated: row.spf_evaluated,
          dkimAuthResults: dkimByRow.get(row.row_id) ?? Object.freeze([]),
          spfAuthResults: spfByRow.get(row.row_id) ?? Object.freeze([]),
          overrideReasons: overridesByRow.get(row.row_id) ?? Object.freeze([]),
          ...(row.inclusion_origin === undefined
            ? {}
            : { inclusionOrigin: inclusionOriginFromValue(row.inclusion_origin) }),
        }),
    ),
  );
  const data: SourceDrilldownData = Object.freeze({
    source: sourceFromRow(source),
    history,
    selectors: selectorObservations(boundedDkim.rows),
    labels: Object.freeze(boundedLabels.rows.map(labelFromRow)),
    historyScope: "retained-detail-window",
    detailTruncated:
      boundedHistory.truncated ||
      boundedDkim.truncated ||
      boundedSpf.truncated ||
      boundedOverrides.truncated ||
      boundedLabels.truncated,
  });

  return Object.freeze({ data, forwarding: assessForwarding(history) });
}

export async function loadSourceObservationPage(
  database: SourceDatabase,
  tenantId: string,
  sourceIp: string,
  query: SourceObservationPageQuery,
): Promise<SourceObservationPage | null> {
  const scope = requiredScope(tenantId, sourceIp);
  if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 100) {
    throw new Error("Source observation page limit is invalid.");
  }
  const source = await database.first<{ readonly tenant_id: string }>({
    sql: "SELECT tenant_id FROM source WHERE tenant_id = ? AND ip = ?",
    params: scope,
  });
  if (source === null) return null;
  assertTenant(source.tenant_id, tenantId);

  const after = query.after;
  const historyRows = await database.all<HistoryRow>({
    sql: `
      SELECT
        row.tenant_id, row.id AS row_id, row.report_id,
        report.policy_domain, report.period_start, report.period_end,
        ${messageCountSql("row.count")} AS message_count, row.disposition,
        row.dkim_evaluated, row.spf_evaluated,
        CASE
          WHEN report.authenticity_effective_disposition IS NULL THEN 'unassessed'
          WHEN latest_override.decision = 'include' THEN 'operator-included'
          ELSE 'authentically-included'
        END AS inclusion_origin
      FROM dmarc_row AS row
      INNER JOIN report
        ON report.tenant_id = row.tenant_id
       AND report.id = row.report_id
      LEFT JOIN report_authenticity_override AS latest_override
        ON latest_override.tenant_id = report.tenant_id
       AND latest_override.report_id = report.id
       AND latest_override.commit_order = (
         SELECT MAX(candidate.commit_order)
         FROM report_authenticity_override AS candidate
         WHERE candidate.tenant_id = report.tenant_id
           AND candidate.report_id = report.id
       )
      WHERE row.tenant_id = ? AND row.source_ip = ?
        AND (report.authenticity_effective_disposition IS NULL
          OR report.authenticity_effective_disposition = 'include')
        ${
          after === undefined
            ? ""
            : `AND (
              report.period_end < ? OR
              (report.period_end = ? AND row.id < ?)
            )`
        }
      ORDER BY report.period_end DESC, row.id DESC
      LIMIT ?
    `,
    params: [
      ...scope,
      ...(after === undefined ? [] : [after.periodEnd, after.periodEnd, after.rowId]),
      query.limit + 1,
    ],
  });
  assertRowsTenant(historyRows, tenantId);
  const hasMore = historyRows.length > query.limit;
  const pageRows = Object.freeze(historyRows.slice(0, query.limit));
  if (pageRows.length === 0) {
    return Object.freeze({ observations: Object.freeze([]), next: null });
  }

  const rowIds = pageRows.map((row) => row.row_id);
  const dkimRows: DkimRow[] = [];
  const spfRows: SpfRow[] = [];
  const overrideRows: OverrideRow[] = [];
  // D1 accepts at most 100 bound parameters. Tenant and source occupy two,
  // leaving 98 row IDs per child hydration query.
  for (let offset = 0; offset < rowIds.length; offset += 98) {
    const chunk = rowIds.slice(offset, offset + 98);
    const placeholders = chunk.map(() => "?").join(", ");
    const childScope = [scope[0], scope[1], ...chunk];
    dkimRows.push(
      ...(await database.all<DkimRow>({
        sql: `
          SELECT auth.tenant_id, auth.dmarc_row_id AS row_id,
                 auth.domain, auth.selector, auth.result, auth.human_result,
                 report.period_start, report.period_end
          FROM dmarc_auth_dkim AS auth
          INNER JOIN dmarc_row AS row
            ON row.tenant_id = auth.tenant_id AND row.id = auth.dmarc_row_id
          INNER JOIN report
            ON report.tenant_id = row.tenant_id AND report.id = row.report_id
          WHERE auth.tenant_id = ? AND row.source_ip = ?
            AND row.id IN (${placeholders})
            AND (report.authenticity_effective_disposition IS NULL
              OR report.authenticity_effective_disposition = 'include')
          ORDER BY report.period_end DESC, row.id DESC,
                   auth.domain, auth.selector
        `,
        params: childScope,
      })),
    );
    spfRows.push(
      ...(await database.all<SpfRow>({
        sql: `
          SELECT auth.tenant_id, auth.dmarc_row_id AS row_id,
                 auth.domain, auth.scope, auth.result
          FROM dmarc_auth_spf AS auth
          INNER JOIN dmarc_row AS row
            ON row.tenant_id = auth.tenant_id AND row.id = auth.dmarc_row_id
          INNER JOIN report
            ON report.tenant_id = row.tenant_id AND report.id = row.report_id
          WHERE auth.tenant_id = ? AND row.source_ip = ?
            AND row.id IN (${placeholders})
            AND (report.authenticity_effective_disposition IS NULL
              OR report.authenticity_effective_disposition = 'include')
          ORDER BY row.id DESC, auth.domain, auth.scope
        `,
        params: childScope,
      })),
    );
    overrideRows.push(
      ...(await database.all<OverrideRow>({
        sql: `
          SELECT override.tenant_id, override.dmarc_row_id AS row_id,
                 override.reason_type, override.comment
          FROM dmarc_override AS override
          INNER JOIN dmarc_row AS row
            ON row.tenant_id = override.tenant_id
           AND row.id = override.dmarc_row_id
          WHERE override.tenant_id = ? AND row.source_ip = ?
            AND row.id IN (${placeholders})
          ORDER BY row.id DESC, override.reason_type
        `,
        params: childScope,
      })),
    );
  }
  assertRowsTenant(dkimRows, tenantId);
  assertRowsTenant(spfRows, tenantId);
  assertRowsTenant(overrideRows, tenantId);
  const dkimByRow = groupByRow(
    dkimRows,
    (row): SourceAuthResult => ({
      domain: row.domain,
      selector: normalizedOptional(row.selector),
      scope: null,
      result: row.result,
      humanResult: row.human_result,
    }),
  );
  const spfByRow = groupByRow(
    spfRows,
    (row): SourceAuthResult => ({
      domain: row.domain,
      selector: null,
      scope: row.scope,
      result: row.result,
      humanResult: null,
    }),
  );
  const overridesByRow = groupByRow(overrideRows, (row) =>
    presentOverrideReason(row.reason_type, row.comment),
  );
  const observations = Object.freeze(
    pageRows.map((row) =>
      Object.freeze({
        rowId: row.row_id,
        reportId: row.report_id,
        policyDomain: row.policy_domain,
        periodStart: row.period_start,
        periodEnd: row.period_end,
        messageCount: row.message_count,
        disposition: row.disposition,
        dkimEvaluated: row.dkim_evaluated,
        spfEvaluated: row.spf_evaluated,
        dkimAuthResults: dkimByRow.get(row.row_id) ?? Object.freeze([]),
        spfAuthResults: spfByRow.get(row.row_id) ?? Object.freeze([]),
        overrideReasons: overridesByRow.get(row.row_id) ?? Object.freeze([]),
        ...(row.inclusion_origin === undefined
          ? {}
          : { inclusionOrigin: inclusionOriginFromValue(row.inclusion_origin) }),
      }),
    ),
  );
  const last = pageRows.at(-1);
  return Object.freeze({
    observations,
    next:
      hasMore && last !== undefined
        ? Object.freeze({ periodEnd: last.period_end, rowId: last.row_id })
        : null,
  });
}

function boundedRows<T>(values: readonly T[]): {
  readonly rows: readonly T[];
  readonly truncated: boolean;
} {
  return {
    rows: Object.freeze(values.slice(0, MAX_SOURCE_DETAIL_ROWS)),
    truncated: values.length > MAX_SOURCE_DETAIL_ROWS,
  };
}

function sourceFromRow(row: SourceRow): SourceEnrichment {
  return Object.freeze({
    ip: row.ip,
    ptr: row.ptr,
    fcrdnsOk: row.fcrdns_ok === null ? null : row.fcrdns_ok === 1,
    asn: row.asn,
    networkOperator: row.as_org,
    providerKey: row.provider_key,
    automaticClassification: row.classification,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
  });
}

function originCountsFromRow(row: InventoryRow): ReportInclusionMessageCounts | undefined {
  if (
    row.authentically_included_messages === undefined &&
    row.operator_included_messages === undefined &&
    row.unassessed_messages === undefined
  ) {
    return undefined;
  }
  return {
    authenticallyIncluded: nonNegativeInteger(
      row.authentically_included_messages,
      "authentically included message count",
    ),
    operatorIncluded: nonNegativeInteger(
      row.operator_included_messages,
      "operator included message count",
    ),
    unassessed: nonNegativeInteger(row.unassessed_messages, "unassessed message count"),
  };
}

function inclusionOriginFromValue(value: unknown): ReportInclusionOrigin {
  if (
    value === "authentically-included" ||
    value === "operator-included" ||
    value === "unassessed"
  ) {
    return value;
  }
  throw new Error("Source inclusion origin is invalid.");
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

function labelFromRow(row: LabelRow): SourceLabel {
  return Object.freeze({
    label: row.label,
    note: row.note,
    isApproved: row.is_approved === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function untouchedDecision(sourceIp: string): SourceDecisionRecord {
  return Object.freeze({
    sourceIp,
    decision: "uncategorized",
    tags: Object.freeze([]),
    note: null,
    mutedUntil: null,
    forwardingVerdict: null,
    decidedAt: null,
    decidedBy: null,
  });
}

function decisionFromRow(row: DecisionRow): SourceDecisionRecord {
  return Object.freeze({
    sourceIp: row.source_ip,
    decision: sourceDecisionFromStored(row.decision),
    tags: parseStoredTags(row.tags),
    note: row.note,
    mutedUntil: canonicalOptionalTimestamp(row.muted_until, "mute timestamp"),
    forwardingVerdict: checkedForwardingVerdict(row.forwarding_verdict),
    decidedAt: canonicalTimestamp(row.decided_at, "decision timestamp"),
    decidedBy: row.decided_by,
  });
}

function historyFromRow(row: DecisionHistoryRow): SourceDecisionHistoryEntry {
  return Object.freeze({
    at: canonicalTimestamp(row.at, "history timestamp"),
    by: row.by_identity,
    fromDecision: sourceDecisionFromStored(row.from_decision),
    toDecision: sourceDecisionFromStored(row.to_decision),
    tagsAdded: parseStoredTags(row.tags_added),
    tagsRemoved: parseStoredTags(row.tags_removed),
    noteChanged: row.note_changed === 1,
    mutedUntil: canonicalOptionalTimestamp(row.muted_until, "mute timestamp"),
    forwardingVerdict: checkedForwardingVerdict(row.forwarding_verdict),
  });
}

function mergeDecision(
  current: SourceDecisionRecord,
  patch: SourceDecisionPatch,
  decidedAt: string,
  decidedBy: string,
): SourceDecisionRecord {
  const decision =
    patch.decision === undefined ? current.decision : checkedDecision(patch.decision);
  // Sender onboarding tags the address with the classification of its decision.
  // The rollout reads that tag first, so it must not outlive the decision.
  const keptTags =
    decision === current.decision
      ? current.tags
      : replaceClassificationOverrideTag(current.tags, null);
  return Object.freeze({
    sourceIp: current.sourceIp,
    decision,
    tags: patch.tags === undefined ? keptTags : normalizedTags(patch.tags),
    note: patch.note === undefined ? current.note : normalizedNote(patch.note),
    mutedUntil:
      patch.mutedUntil === undefined
        ? current.mutedUntil
        : normalizedTimestamp(patch.mutedUntil, "mute timestamp"),
    forwardingVerdict:
      patch.forwardingVerdict === undefined
        ? current.forwardingVerdict
        : checkedForwardingVerdict(patch.forwardingVerdict),
    decidedAt,
    decidedBy,
  });
}

function decisionCompareAndSwap(
  scope: readonly [string, string],
  current: SourceDecisionRecord,
  next: SourceDecisionRecord,
): SourceQuery {
  const nextValues = [
    storedSourceDecision(next.decision),
    JSON.stringify(next.tags),
    next.note,
    next.mutedUntil,
    next.forwardingVerdict,
    next.decidedAt,
    next.decidedBy,
  ];
  if (current.decidedAt === null && current.decidedBy === null) {
    return {
      sql: `
        INSERT INTO source_decision (
          tenant_id, source_ip, decision, tags, note, muted_until,
          forwarding_verdict, decided_at, decided_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (tenant_id, source_ip) DO NOTHING
      `,
      params: [...scope, ...nextValues],
    };
  }
  return {
    sql: `
      UPDATE source_decision
      SET decision = ?, tags = ?, note = ?, muted_until = ?,
          forwarding_verdict = ?, decided_at = ?, decided_by = ?
      WHERE tenant_id = ? AND source_ip = ?
        AND decision = ? AND tags = ? AND note IS ? AND muted_until IS ?
        AND forwarding_verdict IS ? AND decided_at = ? AND decided_by = ?
    `,
    params: [
      ...nextValues,
      ...scope,
      storedSourceDecision(current.decision),
      JSON.stringify(current.tags),
      current.note,
      current.mutedUntil,
      current.forwardingVerdict,
      current.decidedAt,
      current.decidedBy,
    ],
  };
}

function normalizedTags(values: readonly string[]): readonly string[] {
  const tags = [...new Set(values.map((value) => value.trim().toLowerCase()))];
  if (tags.some((tag) => tag === "") || tags.length > 16) {
    throw new Error("Source decision tags are invalid.");
  }
  return Object.freeze(tags.sort());
}

function normalizedNote(value: string | null): string | null {
  if (value === null) return null;
  const note = value.trim();
  if (note.length > 1000) throw new Error("Source decision note is too long.");
  return note === "" ? null : note;
}

function normalizedTimestamp(value: string | null, name: string): string | null {
  return canonicalOptionalTimestamp(value, name);
}

function canonicalOptionalTimestamp(value: string | null, name: string): string | null {
  return value === null ? null : canonicalTimestamp(value, name);
}

function canonicalTimestamp(value: string, name: string): string {
  const timestamp = value.trim();
  const parsed = new Date(timestamp);
  if (timestamp === "" || Number.isNaN(parsed.getTime())) {
    throw new Error(`Source ${name} is invalid.`);
  }
  return parsed.toISOString();
}

function parseStoredTags(value: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Source decision contains invalid stored tags.");
  }
  if (!Array.isArray(parsed) || !parsed.every((tag) => typeof tag === "string")) {
    throw new Error("Source decision contains invalid stored tags.");
  }
  return normalizedTags(parsed);
}

function checkedDecision(value: string): SourceDecision {
  if (
    value !== "uncategorized" &&
    value !== "authorized" &&
    value !== "forwarder" &&
    value !== "unauthorized"
  ) {
    throw new Error("Source decision contains an unknown decision.");
  }
  return value;
}

function checkedForwardingVerdict(value: string | null): ForwardingVerdict | null {
  if (value !== null && value !== "confirmed" && value !== "rejected") {
    throw new Error("Source decision contains an unknown forwarding verdict.");
  }
  return value;
}

function requiredText(value: string, name: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error(`Source ${name} is required.`);
  return normalized;
}

function selectorObservations(rows: readonly DkimRow[]): readonly SourceSelectorObservation[] {
  const observations = new Map<
    string,
    {
      domain: string;
      selector: string;
      firstSeen: number;
      lastSeen: number;
      results: Set<string>;
    }
  >();

  for (const row of rows) {
    const selector = normalizedOptional(row.selector);
    if (selector === null) continue;
    const domain = row.domain.trim().toLowerCase();
    const key = `${domain}\u0000${selector}`;
    const existing = observations.get(key);
    if (existing === undefined) {
      observations.set(key, {
        domain,
        selector,
        firstSeen: row.period_start,
        lastSeen: row.period_end,
        results: new Set([row.result]),
      });
      continue;
    }
    existing.firstSeen = Math.min(existing.firstSeen, row.period_start);
    existing.lastSeen = Math.max(existing.lastSeen, row.period_end);
    existing.results.add(row.result);
  }

  return Object.freeze(
    [...observations.values()]
      .map((observation) =>
        Object.freeze({
          domain: observation.domain,
          selector: observation.selector,
          firstSeen: observation.firstSeen,
          lastSeen: observation.lastSeen,
          results: Object.freeze([...observation.results].sort()),
        }),
      )
      .sort((left, right) => right.lastSeen - left.lastSeen),
  );
}

function groupByRow<T extends { readonly row_id: number }, U>(
  rows: readonly T[],
  project: (row: T) => U,
): ReadonlyMap<number, readonly U[]> {
  const grouped = new Map<number, U[]>();
  for (const row of rows) {
    const values = grouped.get(row.row_id) ?? [];
    values.push(project(row));
    grouped.set(row.row_id, values);
  }
  return new Map([...grouped.entries()].map(([rowId, values]) => [rowId, Object.freeze(values)]));
}

function normalizedOptional(value: string | null): string | null {
  const normalized = value?.trim().toLowerCase() ?? "";
  return normalized === "" ? null : normalized;
}

function requiredScope(tenantId: string, sourceIp: string): readonly [string, string] {
  const tenant = requiredTenant(tenantId);
  const ip = sourceIp.trim();
  if (ip === "") {
    throw new Error("Source drilldown requires a tenantId and source IP.");
  }
  return [tenant, ip];
}

function requiredTenant(tenantId: string): string {
  const tenant = tenantId.trim();
  if (tenant === "") throw new Error("Source data requires a tenantId.");
  return tenant;
}

function assertRowsTenant(rows: readonly { readonly tenant_id: string }[], tenantId: string): void {
  for (const row of rows) assertTenant(row.tenant_id, tenantId);
}

function assertTenant(actual: string, expected: string): void {
  if (actual !== expected.trim()) {
    throw new Error("Source repository rejected a cross-tenant result.");
  }
}
