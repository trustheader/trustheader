import { boundedMessageCount, messageTotalSql } from "../data/message-counts";
import { sourceEntityCompliance } from "../features/sources/entities";
import type { SourceDatabase } from "../features/sources/repository";

interface Page {
  readonly limit: number;
  readonly offset: number;
}

interface EntityRow {
  tenant_id: string;
  entity_key: string;
  name: string;
  attribution: string;
  weak: number;
  decision: string | null;
  proposed_decision: string | null;
  decision_conflict: string | null;
  message_count: number;
  passing_messages: number;
  forwarding_messages: number;
  has_nonpassing: number;
  address_count: number;
}

interface AddressRow {
  tenant_id: string;
  ip: string;
  ptr: string | null;
  asn: number | null;
  as_org: string | null;
  first_seen: string;
  last_seen: string;
  message_count: number;
  passing_messages: number;
}

// Reattribution can leave entities with no linked IPs. Count and page the same population.
const linkedEntities = `
  FROM source_entity e
  WHERE e.tenant_id = ? AND EXISTS (
    SELECT 1 FROM source_entity_address a
    WHERE a.tenant_id = e.tenant_id AND a.entity_key = e.entity_key
  )`;

const messageTotals = `
  TOTAL(CASE WHEN r.id IS NOT NULL THEN d.count ELSE 0 END) AS message_count,
  TOTAL(CASE WHEN r.id IS NOT NULL AND (d.dkim_evaluated = 'pass' OR d.spf_evaluated = 'pass')
           THEN d.count ELSE 0 END) AS passing_messages`;

const observations = `
  LEFT JOIN dmarc_row d ON d.tenant_id = a.tenant_id AND d.source_ip = a.source_ip
  LEFT JOIN report r ON r.tenant_id = d.tenant_id AND r.id = d.report_id
    AND (r.authenticity_effective_disposition IS NULL OR r.authenticity_effective_disposition = 'include')`;

// Select the page before joining observations. Only the selected entities need full totals.
export async function sourceSummaries(
  database: SourceDatabase,
  tenantId: string,
  page: Page,
  entityKey?: string,
) {
  const rows = await database.all<EntityRow>({
    sql: `WITH selected AS (
      SELECT e.* ${linkedEntities}
      ${entityKey === undefined ? "" : "AND e.entity_key = ?"}
      ORDER BY e.name, e.entity_key LIMIT ? OFFSET ?
    )
    SELECT e.*, decision.decision, ${messageTotals},
      MAX(CASE WHEN r.id IS NOT NULL AND d.count > 0
          AND d.dkim_evaluated IS NOT 'pass' AND d.spf_evaluated IS NOT 'pass'
        THEN 1 ELSE 0 END) AS has_nonpassing,
      ${messageTotalSql(`CASE WHEN r.id IS NOT NULL AND d.dkim_evaluated = 'pass' AND d.spf_evaluated = 'fail'
               THEN d.count ELSE 0 END`)} AS forwarding_messages,
      COUNT(DISTINCT a.source_ip) AS address_count
    FROM selected e
    JOIN source_entity_address a ON a.tenant_id = e.tenant_id AND a.entity_key = e.entity_key
    LEFT JOIN source_entity_decision decision
      ON decision.tenant_id = e.tenant_id AND decision.entity_key = e.entity_key
    ${observations}
    GROUP BY e.tenant_id, e.entity_key
    ORDER BY e.name, e.entity_key`,
    params: [tenantId, ...(entityKey === undefined ? [] : [entityKey]), page.limit, page.offset],
  });
  return rows.map((row) => {
    if (row.tenant_id !== tenantId)
      throw new Error("MCP source entity crossed the tenant boundary.");
    return {
      key: row.entity_key,
      name: row.name,
      attribution: row.attribution,
      weak: row.weak === 1,
      decision: row.decision ?? "uncategorized",
      proposedDecision: row.proposed_decision ?? (row.forwarding_messages > 0 ? "forwarder" : null),
      decisionConflict: row.decision_conflict,
      messageCount: boundedMessageCount(row.message_count),
      compliancePercent: sourceEntityCompliance(
        row.passing_messages,
        row.message_count,
        row.has_nonpassing === 1,
      ),
      totalAddresses: row.address_count,
    };
  });
}

export async function sourcePage(database: SourceDatabase, tenantId: string, page: Page) {
  const count = await database.first<{ total: number }>({
    sql: `SELECT COUNT(*) AS total ${linkedEntities}`,
    params: [tenantId],
  });
  return { items: await sourceSummaries(database, tenantId, page), totalCount: count?.total ?? 0 };
}

export async function sourceEntityDetail(
  database: SourceDatabase,
  tenantId: string,
  entityKey: string,
  page: Page,
) {
  const [entity] = await sourceSummaries(database, tenantId, { limit: 1, offset: 0 }, entityKey);
  if (entity === undefined) return null;
  const rows = await database.all<AddressRow>({
    sql: `WITH selected AS (
      SELECT tenant_id, source_ip FROM source_entity_address
      WHERE tenant_id = ? AND entity_key = ?
      ORDER BY source_ip LIMIT ? OFFSET ?
    )
    SELECT s.tenant_id, s.ip, s.ptr, s.asn, s.as_org, s.first_seen, s.last_seen, ${messageTotals}
    FROM selected a
    JOIN source s ON s.tenant_id = a.tenant_id AND s.ip = a.source_ip
    ${observations}
    GROUP BY s.tenant_id, s.ip ORDER BY s.ip`,
    params: [tenantId, entityKey, page.limit, page.offset],
  });
  return {
    kind: "entity",
    ...entity,
    addressesAlreadyPaged: true,
    addresses: rows.map((row) => {
      if (row.tenant_id !== tenantId)
        throw new Error("MCP source address crossed the tenant boundary.");
      return {
        ip: row.ip,
        ptr: row.ptr,
        asn: row.asn,
        networkOperator: row.as_org,
        firstSeen: row.first_seen,
        lastSeen: row.message_count === 0 ? null : row.last_seen,
        messageCount: boundedMessageCount(row.message_count),
        passingMessages: boundedMessageCount(row.passing_messages),
      };
    }),
  };
}
