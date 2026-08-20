export interface DkimSelectorObservation {
  readonly domain: string;
  readonly selector: string;
  readonly sourceIp: string;
  readonly firstSeen: number;
  readonly lastSeen: number;
}

export interface DkimSelectorQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface DkimSelectorDatabase {
  all(query: DkimSelectorQuery): Promise<readonly DkimSelectorObservationRow[]>;
}

export function createD1DkimSelectorDatabase(
  database: D1Database,
): DkimSelectorDatabase {
  return {
    async all(query: DkimSelectorQuery) {
      const result = await database
        .prepare(query.sql)
        .bind(...query.params)
        .all<DkimSelectorObservationRow>();
      return result.results;
    },
  };
}

export interface DkimSelectorObservationRow {
  readonly domain: string;
  readonly selector: string;
  readonly source_ip: string;
  readonly first_seen: number;
  readonly last_seen: number;
}

export async function listDkimSelectorObservations(
  database: DkimSelectorDatabase,
  tenantId: string,
  domain: string,
): Promise<readonly DkimSelectorObservation[]> {
  const requiredTenantId = tenantId.trim();
  const normalizedDomain = domain.trim().replace(/\.$/, '').toLowerCase();
  if (requiredTenantId === '' || normalizedDomain === '') {
    throw new Error('DKIM selector lookup scope is invalid.');
  }

  const rows = await database.all({
    sql: `
      SELECT
        lower(auth.domain) AS domain,
        lower(trim(auth.selector)) AS selector,
        row.source_ip,
        MIN(report.period_start) AS first_seen,
        MAX(report.period_end) AS last_seen
      FROM dmarc_auth_dkim AS auth
      INNER JOIN dmarc_row AS row
        ON row.tenant_id = auth.tenant_id
       AND row.id = auth.dmarc_row_id
      INNER JOIN report
        ON report.tenant_id = row.tenant_id
       AND report.id = row.report_id
      WHERE auth.tenant_id = ?
        AND lower(auth.domain) = ?
        AND auth.selector IS NOT NULL
        AND trim(auth.selector) <> ''
        AND (
          report.authenticity_effective_disposition IS NULL
          OR report.authenticity_effective_disposition = 'include'
        )
      GROUP BY
        lower(auth.domain), lower(trim(auth.selector)), row.source_ip
      ORDER BY last_seen DESC, selector, row.source_ip
    `,
    params: [requiredTenantId, normalizedDomain],
  });

  return Object.freeze(
    rows.map((row) =>
      Object.freeze({
        domain: row.domain,
        selector: row.selector,
        sourceIp: row.source_ip,
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
      }),
    ),
  );
}
