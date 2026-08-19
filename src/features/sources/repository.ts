import {
  assessForwarding,
  presentOverrideReason,
  type ForwardingAssessment,
  type SourceAuthResult,
  type SourceDrilldownData,
  type SourceEnrichment,
  type SourceHistoryPoint,
  type SourceInventoryItem,
  type SourceLabel,
  type SourceSelectorObservation,
} from './model';

export interface SourceQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface SourceDatabase {
  first<T>(query: SourceQuery): Promise<T | null>;
  all<T>(query: SourceQuery): Promise<readonly T[]>;
  run(query: SourceQuery): Promise<void>;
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
  };
}

export async function saveSourceLabel(
  database: SourceDatabase,
  write: SourceLabelWrite,
): Promise<void> {
  const [tenant, sourceIp] = requiredScope(write.tenantId, write.sourceIp);
  const label = write.label.trim();
  const updatedAt = write.updatedAt.trim();
  if (label === '' || updatedAt === '') {
    throw new Error('Source label requires a label and update timestamp.');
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
    params: [
      tenant,
      sourceIp,
      label,
      write.note,
      write.isApproved ? 1 : 0,
      updatedAt,
      updatedAt,
    ],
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
        COALESCE(SUM(row.count), 0) AS message_count
      FROM source
      LEFT JOIN dmarc_row AS row
        ON row.tenant_id = source.tenant_id
       AND row.source_ip = source.ip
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
      boundedInventory.rows.map((row) =>
        Object.freeze({
          ...sourceFromRow(row),
          messageCount: row.message_count,
        }),
      ),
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
        row.count AS message_count, row.disposition,
        row.dkim_evaluated, row.spf_evaluated
      FROM dmarc_row AS row
      INNER JOIN report
        ON report.tenant_id = row.tenant_id
       AND report.id = row.report_id
      WHERE row.tenant_id = ? AND row.source_ip = ?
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
      WHERE auth.tenant_id = ? AND row.source_ip = ?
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

  const dkimByRow = groupByRow(boundedDkim.rows, (row): SourceAuthResult => ({
    domain: row.domain,
    selector: normalizedOptional(row.selector),
    scope: null,
    result: row.result,
    humanResult: row.human_result,
  }));
  const spfByRow = groupByRow(boundedSpf.rows, (row): SourceAuthResult => ({
    domain: row.domain,
    selector: null,
    scope: row.scope,
    result: row.result,
    humanResult: null,
  }));
  const overridesByRow = groupByRow(boundedOverrides.rows, (row) =>
    presentOverrideReason(row.reason_type, row.comment),
  );

  const history = Object.freeze(
    boundedHistory.rows.map((row): SourceHistoryPoint =>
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
      }),
    ),
  );
  const data: SourceDrilldownData = Object.freeze({
    source: sourceFromRow(source),
    history,
    selectors: selectorObservations(boundedDkim.rows),
    labels: Object.freeze(boundedLabels.rows.map(labelFromRow)),
    historyScope: 'retained-detail-window',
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
  if (
    !Number.isSafeInteger(query.limit) ||
    query.limit < 1 ||
    query.limit > 100
  ) {
    throw new Error('Source observation page limit is invalid.');
  }
  const source = await database.first<{ readonly tenant_id: string }>({
    sql: 'SELECT tenant_id FROM source WHERE tenant_id = ? AND ip = ?',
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
        row.count AS message_count, row.disposition,
        row.dkim_evaluated, row.spf_evaluated
      FROM dmarc_row AS row
      INNER JOIN report
        ON report.tenant_id = row.tenant_id
       AND report.id = row.report_id
      WHERE row.tenant_id = ? AND row.source_ip = ?
        ${
          after === undefined
            ? ''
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
      ...(after === undefined
        ? []
        : [after.periodEnd, after.periodEnd, after.rowId]),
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
    const placeholders = chunk.map(() => '?').join(', ');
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
          WHERE auth.tenant_id = ? AND row.source_ip = ?
            AND row.id IN (${placeholders})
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
  const dkimByRow = groupByRow(dkimRows, (row): SourceAuthResult => ({
    domain: row.domain,
    selector: normalizedOptional(row.selector),
    scope: null,
    result: row.result,
    humanResult: row.human_result,
  }));
  const spfByRow = groupByRow(spfRows, (row): SourceAuthResult => ({
    domain: row.domain,
    selector: null,
    scope: row.scope,
    result: row.result,
    humanResult: null,
  }));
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

function labelFromRow(row: LabelRow): SourceLabel {
  return Object.freeze({
    label: row.label,
    note: row.note,
    isApproved: row.is_approved === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function selectorObservations(
  rows: readonly DkimRow[],
): readonly SourceSelectorObservation[] {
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
  return new Map(
    [...grouped.entries()].map(([rowId, values]) => [
      rowId,
      Object.freeze(values),
    ]),
  );
}

function normalizedOptional(value: string | null): string | null {
  const normalized = value?.trim().toLowerCase() ?? '';
  return normalized === '' ? null : normalized;
}

function requiredScope(
  tenantId: string,
  sourceIp: string,
): readonly [string, string] {
  const tenant = requiredTenant(tenantId);
  const ip = sourceIp.trim();
  if (ip === '') {
    throw new Error('Source drilldown requires a tenantId and source IP.');
  }
  return [tenant, ip];
}

function requiredTenant(tenantId: string): string {
  const tenant = tenantId.trim();
  if (tenant === '') throw new Error('Source data requires a tenantId.');
  return tenant;
}

function assertRowsTenant(
  rows: readonly { readonly tenant_id: string }[],
  tenantId: string,
): void {
  for (const row of rows) assertTenant(row.tenant_id, tenantId);
}

function assertTenant(actual: string, expected: string): void {
  if (actual !== expected.trim()) {
    throw new Error('Source repository rejected a cross-tenant result.');
  }
}
