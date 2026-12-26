import type { PublicSuffixIndex } from "../../assessment/checks/dmarc/public-suffix";
import { addMessages, boundedMessageCount, messageTotalSql } from "../../data/message-counts";
import { PLATFORM_SEEDS } from "../../enrichment/platform-seeds";
import type { ReportInclusionMessageCounts } from "../../shared/types";
import type { SourceDecision } from "./model";
import type { SourceDatabase } from "./repository";

export type SourceEntityAttribution = "catalogue" | "ptr-base-domain" | "asn-weak" | "unresolved";
export type SourceEntityDecision = SourceDecision | "suspicious";

export interface SourceEntityIdentity {
  readonly key: string;
  readonly name: string;
  readonly attribution: SourceEntityAttribution;
  readonly weak: boolean;
}

export interface SourceEntityAddress {
  readonly ip: string;
  readonly ptr: string | null;
  readonly asn: number | null;
  readonly networkOperator: string | null;
  readonly firstSeen: string;
  readonly lastSeen: string | null;
  readonly messageCount: number;
  readonly passingMessages: number;
  readonly authenticityOrigins?: ReportInclusionMessageCounts;
}

export interface SourceEntity {
  readonly key: string;
  readonly name: string;
  readonly attribution: SourceEntityAttribution;
  readonly weak: boolean;
  readonly decision: SourceEntityDecision;
  readonly proposedDecision: "forwarder" | null;
  readonly decisionConflict: string | null;
  readonly messageCount: number;
  readonly compliancePercent: number | null;
  readonly authenticityOrigins?: ReportInclusionMessageCounts;
  readonly addresses: readonly SourceEntityAddress[];
  readonly showAddressesByDefault: boolean;
}

interface SourceEntityRow {
  readonly tenant_id: string;
  readonly entity_key: string;
  readonly name: string;
  readonly attribution: SourceEntityAttribution;
  readonly weak: 0 | 1;
  readonly proposed_decision: "forwarder" | null;
  readonly decision_conflict: string | null;
  readonly decision: SourceEntityDecision | null;
  readonly source_ip: string;
  readonly ptr: string | null;
  readonly asn: number | null;
  readonly as_org: string | null;
  readonly first_seen: string;
  readonly last_seen: string;
  readonly message_count: number;
  readonly passing_messages: number;
  readonly has_nonpassing: number;
  readonly forwarding_messages: number;
  readonly authentically_included_messages?: number;
  readonly operator_included_messages?: number;
  readonly unassessed_messages?: number;
}

export interface SourceEntitiesPage {
  readonly entities: readonly SourceEntity[];
  readonly truncated: boolean;
}

export async function loadSourceEntities(
  database: SourceDatabase,
  tenantId: string,
): Promise<readonly SourceEntity[]> {
  return (await loadSourceEntitiesPage(database, tenantId)).entities;
}

export async function loadSourceEntitiesPage(
  database: SourceDatabase,
  tenantId: string,
): Promise<SourceEntitiesPage> {
  const tenant = requiredTenant(tenantId);
  const rows = await database.all<SourceEntityRow>({
    sql: `
      SELECT entity.tenant_id, entity.entity_key, entity.name,
             entity.attribution, entity.weak, entity.proposed_decision,
             entity.decision_conflict, decision.decision,
             source.ip AS source_ip, source.ptr, source.asn, source.as_org,
             source.first_seen, source.last_seen,
             TOTAL(CASE WHEN report.id IS NOT NULL THEN row.count ELSE 0 END) AS message_count,
             TOTAL(CASE
               WHEN report.id IS NOT NULL
                 AND (row.dkim_evaluated = 'pass' OR row.spf_evaluated = 'pass')
               THEN row.count ELSE 0 END) AS passing_messages
             , MAX(CASE WHEN report.id IS NOT NULL AND row.count > 0
                 AND row.dkim_evaluated IS NOT 'pass' AND row.spf_evaluated IS NOT 'pass'
               THEN 1 ELSE 0 END) AS has_nonpassing
             , ${messageTotalSql(`CASE
               WHEN report.id IS NOT NULL
                 AND row.dkim_evaluated = 'pass' AND row.spf_evaluated = 'fail'
               THEN row.count ELSE 0 END`)} AS forwarding_messages
             , ${messageTotalSql(`CASE
               WHEN report.authenticity_effective_disposition IS NOT NULL
                 AND (latest_override.decision IS NULL OR latest_override.decision = 'clear')
               THEN row.count ELSE 0 END`)} AS authentically_included_messages
             , ${messageTotalSql(`CASE
               WHEN latest_override.decision = 'include'
               THEN row.count ELSE 0 END`)} AS operator_included_messages
             , ${messageTotalSql(`CASE
               WHEN report.id IS NOT NULL
                 AND report.authenticity_effective_disposition IS NULL
               THEN row.count ELSE 0 END`)} AS unassessed_messages
        FROM source_entity AS entity
        INNER JOIN source_entity_address AS address
          ON address.tenant_id = entity.tenant_id
         AND address.entity_key = entity.entity_key
        INNER JOIN source
          ON source.tenant_id = address.tenant_id
         AND source.ip = address.source_ip
        LEFT JOIN source_entity_decision AS decision
          ON decision.tenant_id = entity.tenant_id
         AND decision.entity_key = entity.entity_key
        LEFT JOIN dmarc_row AS row
          ON row.tenant_id = source.tenant_id
         AND row.source_ip = source.ip
        LEFT JOIN report
          ON report.tenant_id = row.tenant_id
         AND report.id = row.report_id
         AND (
           report.authenticity_effective_disposition IS NULL
           OR report.authenticity_effective_disposition = 'include'
         )
        LEFT JOIN report_authenticity_override AS latest_override
          ON latest_override.tenant_id = report.tenant_id
         AND latest_override.report_id = report.id
         AND latest_override.commit_order = (
           SELECT MAX(candidate.commit_order)
           FROM report_authenticity_override AS candidate
           WHERE candidate.tenant_id = report.tenant_id
             AND candidate.report_id = report.id
         )
       WHERE entity.tenant_id = ?
       GROUP BY entity.tenant_id, entity.entity_key, entity.name,
                entity.attribution, entity.weak, entity.proposed_decision,
                entity.decision_conflict, decision.decision,
                source.ip, source.ptr, source.asn, source.as_org,
                source.first_seen, source.last_seen
       ORDER BY entity.name, source.ip
       LIMIT 1001
    `,
    params: [tenant],
  });
  if (rows.some((row) => row.tenant_id !== tenant)) {
    throw new Error("Source entity query crossed the tenant boundary.");
  }
  const rowLimitExceeded = rows.length > 1_000;
  const boundedRows = rowLimitExceeded ? rows.slice(0, 1_000) : rows;
  const grouped = new Map<string, SourceEntityRow[]>();
  for (const row of boundedRows) {
    let bucket = grouped.get(row.entity_key);
    if (bucket === undefined) {
      bucket = [];
      grouped.set(row.entity_key, bucket);
    }
    bucket.push(row);
  }
  const truncated = rowLimitExceeded || grouped.size > 100;
  const entities = Object.freeze(
    [...grouped.values()].slice(0, 100).map((entityRows) => {
      const first = entityRows[0];
      if (first === undefined) throw new Error("Source entity projection is empty.");
      const addresses = Object.freeze(entityRows.map(addressFromRow));
      const totalWeight = entityRows.reduce((sum, row) => sum + row.message_count, 0);
      const passingWeight = entityRows.reduce((sum, row) => sum + row.passing_messages, 0);
      const forwardingMessages = entityRows.reduce(
        (sum, row) => addMessages(sum, row.forwarding_messages),
        0,
      );
      const hasNonpassing = entityRows.some((row) => row.has_nonpassing === 1);
      const compliancePercent = sourceEntityCompliance(passingWeight, totalWeight, hasNonpassing);
      const authenticityOrigins = sumAuthenticityOrigins(entityRows);
      return Object.freeze({
        key: first.entity_key,
        name: first.name,
        attribution: first.attribution,
        weak: first.weak === 1,
        decision: first.decision ?? "uncategorized",
        proposedDecision: first.proposed_decision ?? (forwardingMessages > 0 ? "forwarder" : null),
        decisionConflict: first.decision_conflict,
        messageCount: boundedMessageCount(totalWeight),
        compliancePercent,
        ...(authenticityOrigins === undefined ? {} : { authenticityOrigins }),
        addresses,
        showAddressesByDefault: shouldShowAddressesByDefault({
          attribution: first.attribution,
          compliancePercent,
        }),
      });
    }),
  );
  return Object.freeze({ entities, truncated });
}

export async function saveSourceEntityDecision(
  database: SourceDatabase,
  input: {
    readonly tenantId: string;
    readonly entityKey: string;
    readonly decision: SourceEntityDecision;
    readonly decidedAt: string;
    readonly decidedBy: string;
  },
): Promise<boolean> {
  const tenant = requiredTenant(input.tenantId);
  const entityKey = requiredText(input.entityKey, "source entity key");
  const existing = await database.first<{ readonly tenant_id: string }>({
    sql: "SELECT tenant_id FROM source_entity WHERE tenant_id = ? AND entity_key = ?",
    params: [tenant, entityKey],
  });
  if (existing === null) return false;
  if (existing.tenant_id !== tenant) throw new Error("Source entity crossed the tenant boundary.");
  await database.run({
    sql: `
      INSERT INTO source_entity_decision (
        tenant_id, entity_key, decision, operator_override, decided_at, decided_by
      ) VALUES (?, ?, ?, 1, ?, ?)
      ON CONFLICT (tenant_id, entity_key) DO UPDATE SET
        decision = excluded.decision,
        operator_override = 1,
        decided_at = excluded.decided_at,
        decided_by = excluded.decided_by
    `,
    params: [tenant, entityKey, input.decision, input.decidedAt, input.decidedBy],
  });
  return true;
}

export function resolveSourceEntityIdentity(input: {
  readonly ip: string;
  readonly providerKey: string | null;
  readonly ptr: string | null;
  readonly ptrConfirmed: boolean;
  readonly asn: number | null;
  readonly networkOperator: string | null;
  readonly publicSuffixIndex?: Pick<PublicSuffixIndex, "organisationalDomain">;
}): SourceEntityIdentity {
  const seed = PLATFORM_SEEDS.find(({ key }) => key === input.providerKey);
  if (seed !== undefined) {
    return Object.freeze({
      key: `catalogue:${seed.key}`,
      name: seed.name,
      attribution: "catalogue",
      weak: false,
    });
  }
  if (input.ptr !== null && input.ptrConfirmed === true && input.publicSuffixIndex !== undefined) {
    try {
      const baseDomain = input.publicSuffixIndex.organisationalDomain(input.ptr);
      if (baseDomain !== null) {
        return Object.freeze({
          key: `domain:${baseDomain}`,
          name: baseDomain,
          attribution: "ptr-base-domain",
          weak: false,
        });
      }
    } catch {
      // An invalid PTR remains unresolved by this stronger attribution method.
    }
  }
  if (input.asn !== null) {
    const label = input.networkOperator?.trim();
    return Object.freeze({
      key: `asn:${String(input.asn)}`,
      name: label === undefined || label === "" ? `AS${String(input.asn)}` : label,
      attribution: "asn-weak",
      weak: true,
    });
  }
  return Object.freeze({
    key: `address:${input.ip}`,
    name: input.ip,
    attribution: "unresolved",
    weak: false,
  });
}

export function sourceEntityCompliance(
  passing: number,
  total: number,
  hasNonpassing = false,
): number | null {
  if (!Number.isInteger(total) || total <= 0) return null;
  const rounded = Math.round((Math.max(0, passing) / total) * 10_000) / 100;
  // Reserve 100% for complete coverage at the displayed two-decimal precision.
  return hasNonpassing ? Math.min(rounded, 99.99) : rounded;
}

export function blockerCountBySource(entities: readonly SourceEntity[]): number {
  return entities.filter(({ decision }) => decision !== "authorized" && decision !== "forwarder")
    .length;
}

export function shouldShowAddressesByDefault(entity: {
  readonly attribution: SourceEntityAttribution;
  readonly compliancePercent: number | null;
}): boolean {
  return (
    entity.attribution === "unresolved" ||
    entity.compliancePercent === null ||
    entity.compliancePercent < 100
  );
}

function addressFromRow(row: SourceEntityRow): SourceEntityAddress {
  const authenticityOrigins = originCountsFromRow(row);
  return Object.freeze({
    ip: row.source_ip,
    ptr: row.ptr,
    asn: row.asn,
    networkOperator: row.as_org,
    firstSeen: row.first_seen,
    lastSeen: row.message_count === 0 ? null : row.last_seen,
    messageCount: boundedMessageCount(row.message_count),
    passingMessages: boundedMessageCount(row.passing_messages),
    ...(authenticityOrigins === undefined ? {} : { authenticityOrigins }),
  });
}

function sumAuthenticityOrigins(
  rows: readonly SourceEntityRow[],
): ReportInclusionMessageCounts | undefined {
  const totals = { authenticallyIncluded: 0, operatorIncluded: 0, unassessed: 0 };
  let present = false;
  for (const row of rows) {
    const origins = originCountsFromRow(row);
    if (origins === undefined) continue;
    present = true;
    totals.authenticallyIncluded = addMessages(
      totals.authenticallyIncluded,
      origins.authenticallyIncluded,
    );
    totals.operatorIncluded = addMessages(totals.operatorIncluded, origins.operatorIncluded);
    totals.unassessed = addMessages(totals.unassessed, origins.unassessed);
  }
  return present ? totals : undefined;
}

function originCountsFromRow(row: SourceEntityRow): ReportInclusionMessageCounts | undefined {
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

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

function requiredTenant(value: string): string {
  return requiredText(value, "tenant id");
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error(`${label} is required.`);
  return normalized;
}
