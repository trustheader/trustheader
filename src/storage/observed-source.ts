import type {
  ObservedSourceEnrichmentSink,
  SourceEnrichmentWrite,
} from '../enrichment/observed-source';

export interface ObservedSourceSqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface ObservedSourceDatabase {
  run(command: ObservedSourceSqlCommand): Promise<void>;
}

export function createD1ObservedSourceDatabase(
  database: D1Database,
): ObservedSourceDatabase {
  return {
    async run(command): Promise<void> {
      await database
        .prepare(command.sql)
        .bind(...command.params)
        .run();
    },
  };
}

export function createObservedSourceEnrichmentSink(
  database: ObservedSourceDatabase,
): ObservedSourceEnrichmentSink {
  return {
    async upsert(enrichment): Promise<void> {
      await database.run(observedSourceUpsert(enrichment));
    },
  };
}

export function observedSourceUpsert(
  enrichment: SourceEnrichmentWrite,
): ObservedSourceSqlCommand {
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
