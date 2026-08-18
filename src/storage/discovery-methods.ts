export interface DiscoveryMethodSqlQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface DiscoveryMethodRow {
  readonly receiver: string;
  readonly discovery_method: string;
  readonly report_count: number;
}

export interface DiscoveryMethodDatabase {
  all(query: DiscoveryMethodSqlQuery): Promise<readonly DiscoveryMethodRow[]>;
}

export interface ReceiverDiscoveryMethodSummary {
  readonly receiver: string;
  readonly psl: number;
  readonly treewalk: number;
  readonly total: number;
}

export function createD1DiscoveryMethodDatabase(
  database: D1Database,
): DiscoveryMethodDatabase {
  return {
    async all(query) {
      const result = await database
        .prepare(query.sql)
        .bind(...query.params)
        .all<DiscoveryMethodRow>();
      return result.results;
    },
  };
}

export async function listDiscoveryMethodsByReceiver(
  database: DiscoveryMethodDatabase,
  tenantId: string,
  policyDomain: string,
): Promise<readonly ReceiverDiscoveryMethodSummary[]> {
  const tenant = tenantId.trim();
  const domain = policyDomain.trim().toLowerCase().replace(/\.$/u, '');
  if (tenant === '' || domain === '') {
    throw new Error('Discovery-method reporting scope is invalid.');
  }

  const rows = await database.all({
    sql: `
      SELECT
        lower(substr(reporter_email, instr(reporter_email, '@') + 1)) AS receiver,
        discovery_method,
        COUNT(*) AS report_count
      FROM report
      WHERE tenant_id = ?
        AND lower(policy_domain) = ?
        AND discovery_method IN ('psl', 'treewalk')
        AND instr(reporter_email, '@') > 1
      GROUP BY receiver, discovery_method
      ORDER BY receiver, discovery_method
    `,
    params: [tenant, domain],
  });

  const summaries = new Map<
    string,
    { receiver: string; psl: number; treewalk: number }
  >();
  for (const row of rows) {
    if (
      row.receiver === '' ||
      (row.discovery_method !== 'psl' && row.discovery_method !== 'treewalk') ||
      !Number.isSafeInteger(row.report_count) ||
      row.report_count < 1
    ) {
      throw new Error('Discovery-method query returned an invalid row.');
    }
    const summary = summaries.get(row.receiver) ?? {
      receiver: row.receiver,
      psl: 0,
      treewalk: 0,
    };
    summary[row.discovery_method] = row.report_count;
    summaries.set(row.receiver, summary);
  }

  return Object.freeze(
    [...summaries.values()].map((summary) =>
      Object.freeze({
        ...summary,
        total: summary.psl + summary.treewalk,
      }),
    ),
  );
}
