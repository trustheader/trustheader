import { messageTotalSql } from "../../data/message-counts";
import type { SourceDatabase } from "../sources/repository";

export interface SpfSourceObservation {
  readonly ip: string;
  readonly entityKey: string;
  readonly entityName: string;
  readonly messageCount: number;
}

interface SpfSourceObservationRow {
  readonly tenant_id: string;
  readonly source_ip: string;
  readonly entity_key: string;
  readonly entity_name: string;
  readonly message_count: number;
}

const MAX_OBSERVED_ADDRESSES = 1_000;

export async function loadSpfSourceObservations(
  database: SourceDatabase,
  input: {
    readonly tenantId: string;
    readonly policyDomain: string;
    readonly periodStart: number;
    readonly periodEnd: number;
  },
): Promise<readonly SpfSourceObservation[]> {
  const tenantId = requiredText(input.tenantId, "tenant id");
  const policyDomain = requiredText(input.policyDomain, "policy domain");
  if (
    !Number.isSafeInteger(input.periodStart) ||
    !Number.isSafeInteger(input.periodEnd) ||
    input.periodStart > input.periodEnd
  ) {
    throw new Error("SPF activity period is invalid.");
  }
  const rows = await database.all<SpfSourceObservationRow>({
    sql: `
      SELECT report.tenant_id, row.source_ip, entity.entity_key,
             entity.name AS entity_name, ${messageTotalSql("row.count")} AS message_count
      FROM report
      INNER JOIN dmarc_row AS row
        ON row.tenant_id = report.tenant_id AND row.report_id = report.id
      INNER JOIN source_entity_address AS address
        ON address.tenant_id = row.tenant_id AND address.source_ip = row.source_ip
      INNER JOIN source_entity AS entity
        ON entity.tenant_id = address.tenant_id AND entity.entity_key = address.entity_key
      WHERE report.tenant_id = ? AND report.policy_domain = ?
        AND report.period_end >= ? AND report.period_end <= ?
      GROUP BY report.tenant_id, row.source_ip, entity.entity_key, entity.name
      ORDER BY TOTAL(row.count) DESC, row.source_ip
      LIMIT ?
    `,
    params: [
      tenantId,
      policyDomain,
      input.periodStart,
      input.periodEnd,
      MAX_OBSERVED_ADDRESSES + 1,
    ],
  });
  if (rows.length > MAX_OBSERVED_ADDRESSES) {
    throw new Error("SPF activity source bound exceeded.");
  }
  if (rows.some((row) => row.tenant_id !== tenantId)) {
    throw new Error("SPF activity query crossed the tenant boundary.");
  }
  return Object.freeze(
    rows.map((row) => {
      if (!Number.isSafeInteger(row.message_count) || row.message_count < 0) {
        throw new Error("SPF activity message count is invalid.");
      }
      return Object.freeze({
        ip: requiredText(row.source_ip, "source address"),
        entityKey: requiredText(row.entity_key, "source entity key"),
        entityName: requiredText(row.entity_name, "source entity name"),
        messageCount: row.message_count,
      });
    }),
  );
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error(`${label} is required.`);
  return normalized;
}
