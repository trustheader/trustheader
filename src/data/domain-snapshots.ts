import { prepareTenantScoped } from './tenant';
import type {
  DomainDnsSnapshot,
  DomainDnsSnapshotRecord,
} from '../domains/snapshot';

export interface DomainDnsSnapshotStore {
  persist(snapshot: DomainDnsSnapshot): Promise<void>;
  latest(tenantId: string, domain: string): Promise<DomainDnsSnapshot | null>;
}

type SnapshotDatabase = D1Database;

interface SnapshotHeaderRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly domain: string;
  readonly observed_at: string;
  readonly trigger: DomainDnsSnapshot['trigger'];
}

interface SnapshotRecordRow {
  readonly record_kind: DomainDnsSnapshotRecord['recordKind'];
  readonly lookup_name: string;
  readonly record_type: DomainDnsSnapshotRecord['recordType'];
  readonly selector_key: string;
  readonly answer_index: number;
  readonly state: DomainDnsSnapshotRecord['state'];
  readonly value: string | null;
  readonly preference: number | null;
  readonly error_code: string | null;
}

export function createD1DomainSnapshotStore(
  database: SnapshotDatabase,
): DomainDnsSnapshotStore {
  return {
    async persist(snapshot) {
      const header = prepareTenantScoped(
        database,
        snapshot.tenantId,
        `INSERT INTO domain_dns_snapshot
             (tenant_id, id, domain, observed_at, trigger)
           VALUES (?, ?, ?, ?, ?)`,
        [snapshot.id, snapshot.domain, snapshot.observedAt, snapshot.trigger],
      ) as D1PreparedStatement;
      const records = snapshot.records.map(
        (record) =>
          prepareTenantScoped(
            database,
            snapshot.tenantId,
            `INSERT INTO domain_dns_snapshot_record
               (tenant_id, snapshot_id, record_kind, lookup_name, record_type,
                selector_key, answer_index, state, value, preference, error_code)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              snapshot.id,
              record.recordKind,
              record.lookupName,
              record.recordType,
              record.selectorKey,
              record.answerIndex,
              record.state,
              record.value,
              record.preference,
              record.errorCode,
            ],
          ) as D1PreparedStatement,
      );
      await database.batch([header, ...records]);
    },

    async latest(tenantId, domain) {
      const header = (await prepareTenantScoped(
        database,
        tenantId,
        `SELECT id, tenant_id, domain, observed_at, trigger
         FROM domain_dns_snapshot
         WHERE tenant_id = ? AND domain = ?
         ORDER BY observed_at DESC, id DESC
         LIMIT 1`,
        [domain],
      ).first()) as SnapshotHeaderRow | null;
      if (header === null) return null;
      if (header.tenant_id !== tenantId) {
        throw new Error(
          'domain_dns_snapshot read returned a foreign tenant row',
        );
      }
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT record_kind, lookup_name, record_type, selector_key,
                answer_index, state, value, preference, error_code
         FROM domain_dns_snapshot_record
         WHERE tenant_id = ? AND snapshot_id = ?
         ORDER BY lookup_name, record_type, selector_key, answer_index`,
        [header.id],
      ).all();
      return Object.freeze({
        id: header.id,
        tenantId: header.tenant_id,
        domain: header.domain,
        observedAt: header.observed_at,
        trigger: header.trigger,
        records: Object.freeze(
          (result.results as SnapshotRecordRow[]).map((record) =>
            Object.freeze({
              recordKind: record.record_kind,
              lookupName: record.lookup_name,
              recordType: record.record_type,
              selectorKey: record.selector_key,
              answerIndex: record.answer_index,
              state: record.state,
              value: record.value,
              preference: record.preference,
              errorCode: record.error_code,
            }),
          ),
        ),
      });
    },
  };
}
