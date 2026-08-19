import { prepareTenantScoped, type TenantDatabase } from './tenant';
import type { IngestMode } from '../ingest/addressing';
import type { MonitoredDomainRow } from '../shared/types';

export type DomainDatabase = TenantDatabase;

export interface RetainedCounts {
  readonly reports: number;
  readonly assessmentRuns: number;
}

export interface MonitoredDomainStore {
  list(tenantId: string): Promise<MonitoredDomainRow[]>;
  find(tenantId: string, domain: string): Promise<MonitoredDomainRow | null>;
  insert(
    tenantId: string,
    domain: string,
    ingestMode: IngestMode,
    reportToken: string,
    addedAt: string,
  ): Promise<void>;
  update(
    tenantId: string,
    domain: string,
    ingestMode: IngestMode,
    isActive: 0 | 1,
  ): Promise<boolean>;
  remove(tenantId: string, domain: string): Promise<boolean>;
  retainedCounts(tenantId: string, domain: string): Promise<RetainedCounts>;
}

export function createD1MonitoredDomainStore(
  database: DomainDatabase,
): MonitoredDomainStore {
  return {
    async list(tenantId) {
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `
          SELECT tenant_id, domain, added_at, ingest_mode, report_token, is_active
          FROM monitored_domain
          WHERE tenant_id = ?
          ORDER BY is_active DESC, added_at DESC
        `,
      ).all();
      const rows = result.results as MonitoredDomainRow[];
      if (rows.some((item) => item.tenant_id !== tenantId)) {
        throw new Error('monitored_domain read returned a foreign tenant row');
      }
      return rows;
    },

    async find(tenantId, domain) {
      const row = (await prepareTenantScoped(
        database,
        tenantId,
        `
          SELECT tenant_id, domain, added_at, ingest_mode, report_token, is_active
          FROM monitored_domain
          WHERE tenant_id = ? AND domain = ?
        `,
        [domain],
      ).first()) as MonitoredDomainRow | null;
      if (row !== null && row.tenant_id !== tenantId) {
        throw new Error('monitored_domain read returned a foreign tenant row');
      }
      return row;
    },

    async insert(tenantId, domain, ingestMode, reportToken, addedAt) {
      await prepareTenantScoped(
        database,
        tenantId,
        `
          INSERT INTO monitored_domain
            (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
          VALUES (?, ?, ?, ?, ?, 1)
        `,
        [domain, addedAt, ingestMode, reportToken],
      ).run();
    },

    async update(tenantId, domain, ingestMode, isActive) {
      const result = (await prepareTenantScoped(
        database,
        tenantId,
        `
          UPDATE monitored_domain
          SET ingest_mode = ?2, is_active = ?3
          WHERE tenant_id = ?1 AND domain = ?4
        `,
        [ingestMode, isActive, domain],
      ).run()) as { meta?: { changes?: number } };
      return (result.meta?.changes ?? 0) > 0;
    },

    async remove(tenantId, domain) {
      const result = (await prepareTenantScoped(
        database,
        tenantId,
        `
          DELETE FROM monitored_domain
          WHERE tenant_id = ? AND domain = ?
        `,
        [domain],
      ).run()) as { meta?: { changes?: number } };
      return (result.meta?.changes ?? 0) > 0;
    },

    async retainedCounts(tenantId, domain) {
      const row = (await prepareTenantScoped(
        database,
        tenantId,
        `
          SELECT
            (SELECT COUNT(*) FROM report
              WHERE tenant_id = ?1 AND policy_domain = ?2) AS reports,
            (SELECT COUNT(*) FROM assessment_run
              WHERE tenant_id = ?1 AND domain = ?2) AS assessment_runs
        `,
        [domain],
      ).first()) as { reports?: number; assessment_runs?: number } | null;
      return {
        reports: row?.reports ?? 0,
        assessmentRuns: row?.assessment_runs ?? 0,
      };
    },
  };
}
