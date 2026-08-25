import type {
  ObservedSourceEnrichmentSink,
  SourceEnrichmentWrite,
} from "../enrichment/observed-source";

export interface ObservedSourceSqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface ObservedSourceDatabase {
  run(command: ObservedSourceSqlCommand): Promise<void>;
  batch?(commands: readonly ObservedSourceSqlCommand[]): Promise<void>;
}

export function createD1ObservedSourceDatabase(database: D1Database): ObservedSourceDatabase {
  return {
    async run(command): Promise<void> {
      await database
        .prepare(command.sql)
        .bind(...command.params)
        .run();
    },
    async batch(commands): Promise<void> {
      await database.batch(
        commands.map((command) => database.prepare(command.sql).bind(...command.params)),
      );
    },
  };
}

export function createObservedSourceEnrichmentSink(
  database: ObservedSourceDatabase,
): ObservedSourceEnrichmentSink {
  return {
    async upsert(enrichment): Promise<void> {
      const source = observedSourceUpsert(enrichment);
      if (database.batch === undefined) {
        await database.run(source);
        return;
      }
      await database.batch([
        source,
        sourceEntityUpsert(enrichment),
        sourceEntityAddressUpsert(enrichment),
      ]);
    },
  };
}

export function sourceEntityUpsert(enrichment: SourceEnrichmentWrite): ObservedSourceSqlCommand {
  const entity = fallbackEntity(enrichment);
  return {
    sql: `
      INSERT INTO source_entity (
        tenant_id, entity_key, name, attribution, weak, proposed_decision, decision_conflict
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL)
      ON CONFLICT (tenant_id, entity_key) DO UPDATE SET
        name = excluded.name,
        attribution = excluded.attribution,
        weak = excluded.weak
    `,
    params: [enrichment.tenantId, entity.key, entity.name, entity.attribution, entity.weak ? 1 : 0],
  };
}

export function sourceEntityAddressUpsert(
  enrichment: SourceEnrichmentWrite,
): ObservedSourceSqlCommand {
  const entity = fallbackEntity(enrichment);
  return {
    sql: `
      INSERT INTO source_entity_address (tenant_id, source_ip, entity_key)
      VALUES (?, ?, ?)
      ON CONFLICT (tenant_id, source_ip) DO UPDATE SET
        entity_key = excluded.entity_key
    `,
    params: [enrichment.tenantId, enrichment.ip, entity.key],
  };
}

function fallbackEntity(enrichment: SourceEnrichmentWrite) {
  if (enrichment.entity !== undefined) return enrichment.entity;
  if (enrichment.asn !== null) {
    return {
      key: `asn:${String(enrichment.asn)}`,
      name: enrichment.operator?.trim() || `AS${String(enrichment.asn)}`,
      attribution: "asn-weak",
      weak: true,
    } as const;
  }
  return {
    key: `address:${enrichment.ip}`,
    name: enrichment.ip,
    attribution: "unresolved",
    weak: false,
  } as const;
}

export function observedSourceUpsert(enrichment: SourceEnrichmentWrite): ObservedSourceSqlCommand {
  return {
    sql: `
      INSERT INTO source (
        tenant_id, ip, ptr, fcrdns_ok, asn, as_org,
        provider_key, classification, first_seen, last_seen
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
      ON CONFLICT (tenant_id, ip) DO UPDATE SET
        ptr = CASE
          WHEN ? = 'lookup-failed' AND excluded.ptr IS NULL THEN source.ptr
          ELSE excluded.ptr
        END,
        fcrdns_ok = CASE
          WHEN ? = 'lookup-failed' THEN source.fcrdns_ok
          ELSE excluded.fcrdns_ok
        END,
        asn = CASE
          WHEN excluded.asn IS NULL THEN source.asn
          ELSE excluded.asn
        END,
        as_org = CASE
          WHEN excluded.as_org IS NULL THEN source.as_org
          ELSE excluded.as_org
        END,
        last_seen = CASE
          WHEN excluded.last_seen > source.last_seen THEN excluded.last_seen
          ELSE source.last_seen
        END
    `,
    params: [
      enrichment.tenantId,
      enrichment.ip,
      enrichment.ptr,
      enrichment.fcrdns_ok,
      enrichment.asn,
      enrichment.operator,
      enrichment.observedAt,
      enrichment.observedAt,
      enrichment.reverse_dns_state,
      enrichment.reverse_dns_state,
    ],
  };
}
