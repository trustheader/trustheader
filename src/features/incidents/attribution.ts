import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import type { SourceEntityDecision } from "../sources/entities";
import type { IncidentSummary } from "./types";

type IncidentSourceEntity = NonNullable<IncidentSummary["sourceEntity"]>;

// Read the same stored entity decision as Sources, without its bounded inventory
// or report-volume aggregation. Provider/ASN identity is never authorization.
export async function incidentSourceEntities(
  database: TenantDatabase,
  tenantId: string,
  sourceIps: readonly string[],
): Promise<ReadonlyMap<string, IncidentSourceEntity>> {
  const entities = new Map<string, IncidentSourceEntity>();
  const ips = [...new Set(sourceIps)];
  // Stay below D1's 100-bound-parameter ceiling; reads remain sequential.
  for (let offset = 0; offset < ips.length; offset += 98) {
    const chunk = ips.slice(offset, offset + 98);
    const result = await prepareTenantScoped(
      database,
      tenantId,
      `
      SELECT address.tenant_id, address.source_ip, entity.entity_key, entity.name,
        COALESCE(decision.decision, 'uncategorized') AS decision
      FROM source_entity_address AS address
      INNER JOIN source_entity AS entity
        ON entity.tenant_id = address.tenant_id AND entity.entity_key = address.entity_key
      LEFT JOIN source_entity_decision AS decision
        ON decision.tenant_id = entity.tenant_id AND decision.entity_key = entity.entity_key
      WHERE address.tenant_id = ? AND address.source_ip IN (${chunk.map(() => "?").join(", ")})
    `,
      chunk,
    ).all();
    for (const value of result.results) {
      if (typeof value !== "object" || value === null || Array.isArray(value))
        throw new Error("Invalid incident source entity.");
      const row = value as Record<string, unknown>;
      if (
        row.tenant_id !== tenantId ||
        typeof row.source_ip !== "string" ||
        !chunk.includes(row.source_ip) ||
        typeof row.entity_key !== "string" ||
        row.entity_key === "" ||
        typeof row.name !== "string" ||
        row.name === "" ||
        !isDecision(row.decision)
      )
        throw new Error("Invalid incident source entity scope or decision.");
      entities.set(row.source_ip, { key: row.entity_key, name: row.name, decision: row.decision });
    }
  }
  return entities;
}

export function annotateIncident<T extends IncidentSummary>(
  incident: T,
  entities: ReadonlyMap<string, IncidentSourceEntity>,
): T {
  return { ...incident, sourceEntity: entities.get(incident.sourceIp) ?? null };
}

function isDecision(value: unknown): value is SourceEntityDecision {
  return (
    typeof value === "string" &&
    ["uncategorized", "authorized", "unauthorized", "forwarder", "suspicious"].includes(value)
  );
}
