import { INBOUND_ALERT_RULE_DEFAULTS } from "../alerting/inbound-rules";
import type { EvidenceAvailability } from "../features/reports/models";
import type { IngestMode } from "../ingest/addressing";
import type { MonitoredDomainRow, ReportInclusionMessageCounts } from "../shared/types";
import { type SnapshotPurgeOptions, snapshotPurgeStatements } from "./domain-purge";
import { prepareTenantScoped, type TenantDatabase, type TenantStatement } from "./tenant";

export type DomainDatabase = TenantDatabase;

export interface RetainedCounts {
  readonly reports: number;
  readonly assessmentRuns: number;
}

export interface DomainReportEvidence {
  readonly observedMessageCount: number | null;
  readonly evidenceAvailability: EvidenceAvailability;
  /** Operator inclusion is a review decision, never an authenticity verdict. */
  readonly inclusionMessageCounts?: ReportInclusionMessageCounts;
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
    intentionallyNonSending: 0 | 1 | null,
    updatedAt?: string,
  ): Promise<boolean>;
  remove(tenantId: string, domain: string): Promise<boolean>;
  retainedCounts(tenantId: string, domain: string): Promise<RetainedCounts>;
  observedMessageCount?(tenantId: string, domain: string): Promise<number | null>;
  reportEvidence?(tenantId: string, domain: string): Promise<DomainReportEvidence>;
}

export function createD1MonitoredDomainStore(
  database: DomainDatabase,
  options: SnapshotPurgeOptions = {},
): MonitoredDomainStore {
  return {
    async list(tenantId) {
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `
          SELECT tenant_id, domain, added_at, report_expectation_started_at,
                 ingest_mode, report_token, is_active, intentionally_non_sending
          FROM monitored_domain
          WHERE tenant_id = ?
          ORDER BY is_active DESC, added_at DESC
        `,
      ).all();
      const rows = result.results as MonitoredDomainRow[];
      if (rows.some((item) => item.tenant_id !== tenantId)) {
        throw new Error("monitored_domain read returned a foreign tenant row");
      }
      return rows;
    },

    async find(tenantId, domain) {
      const row = (await prepareTenantScoped(
        database,
        tenantId,
        `
          SELECT tenant_id, domain, added_at, report_expectation_started_at,
                 ingest_mode, report_token, is_active, intentionally_non_sending
          FROM monitored_domain
          WHERE tenant_id = ? AND domain = ?
        `,
        [domain],
      ).first()) as MonitoredDomainRow | null;
      if (row !== null && row.tenant_id !== tenantId) {
        throw new Error("monitored_domain read returned a foreign tenant row");
      }
      return row;
    },

    async insert(tenantId, domain, ingestMode, reportToken, addedAt) {
      const statements = [
        prepareTenantScoped(
          database,
          tenantId,
          `
            INSERT INTO monitored_domain
              (tenant_id, domain, added_at, report_expectation_started_at,
               ingest_mode, report_token, is_active)
            VALUES (?, ?, ?, ?, ?, ?, 1)
          `,
          [domain, addedAt, addedAt, ingestMode, reportToken],
        ),
        ingestAddressUpsert(database, tenantId, domain, ingestMode, reportToken, "active", addedAt),
        noReportRuleReconcile(database, tenantId, domain, addedAt),
        pipelineQuietRuleReconcile(database, tenantId, addedAt),
        ...wave24RuleReconcile(database, tenantId, domain, addedAt),
        ...wave27InboundRuleReconcile(database, tenantId, domain, addedAt),
      ];
      await atomicBatch(database, statements);
    },

    async update(
      tenantId,
      domain,
      ingestMode,
      isActive,
      intentionallyNonSending,
      updatedAt = new Date().toISOString(),
    ) {
      const statements = [
        prepareTenantScoped(
          database,
          tenantId,
          `UPDATE ingest_address
           SET state = 'removed', updated_at = ?2
           WHERE tenant_id = ?1 AND policy_domain = ?3
             AND state IN ('active', 'inactive')`,
          [updatedAt, domain],
        ),
        prepareTenantScoped(
          database,
          tenantId,
          `
            UPDATE monitored_domain
            SET ingest_mode = ?2, is_active = ?3,
                intentionally_non_sending = ?4,
                report_expectation_started_at = CASE
                  WHEN is_active = 0 AND ?3 = 1 THEN ?6
                  ELSE report_expectation_started_at
                END
            WHERE tenant_id = ?1 AND domain = ?5
          `,
          [ingestMode, isActive, intentionallyNonSending, domain, updatedAt],
        ),
        prepareTenantScoped(
          database,
          tenantId,
          `INSERT INTO ingest_address (
             tenant_id, policy_domain, ingest_mode, address_kind, address_key,
             state, created_at, updated_at
           )
           SELECT tenant_id, domain, ingest_mode,
                  CASE ingest_mode WHEN 'central' THEN 'central-token'
                                   ELSE 'per-zone-domain' END,
                  CASE ingest_mode WHEN 'central' THEN report_token
                                   ELSE domain END,
                  CASE is_active WHEN 1 THEN 'active' ELSE 'inactive' END,
                  ?2, ?2
           FROM monitored_domain
           WHERE tenant_id = ?1 AND domain = ?3
           ON CONFLICT (tenant_id, policy_domain, address_kind, address_key)
           DO UPDATE SET ingest_mode = excluded.ingest_mode,
                         state = excluded.state,
                         updated_at = excluded.updated_at`,
          [updatedAt, domain],
        ),
      ];
      const results = await atomicBatch(database, statements);
      return batchChanges(results[1]) > 0;
    },

    async remove(tenantId, domain) {
      return removeMonitoredDomain(database, tenantId, domain, new Date().toISOString(), options);
    },

    /*
     * The remaining methods are read-only. Address-directory lifecycle writes
     * above share one D1 batch with the monitored-domain mutation so the
     * processor can never observe a half-applied mode or active-state change.
     */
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

    async observedMessageCount(tenantId, domain) {
      return (await loadReportEvidence(database, tenantId, domain)).observedMessageCount;
    },

    async reportEvidence(tenantId, domain) {
      return loadReportEvidence(database, tenantId, domain);
    },
  };
}

async function loadReportEvidence(
  database: DomainDatabase,
  tenantId: string,
  domain: string,
): Promise<DomainReportEvidence> {
  const row = (await prepareTenantScoped(
    database,
    tenantId,
    `SELECT
       COALESCE(SUM(dmarc_row.count), 0) AS message_count,
       COUNT(DISTINCT report.id) AS report_count,
       COUNT(DISTINCT CASE WHEN report.record_count > 0 THEN report.id END)
         AS positive_record_report_count,
       COUNT(dmarc_row.id) AS detail_row_count,
       COALESCE(SUM(CASE
         WHEN report.authenticity_effective_disposition IS NULL THEN dmarc_row.count
         ELSE 0 END), 0) AS unassessed_messages,
       COALESCE(SUM(CASE
         WHEN report.authenticity_effective_disposition = 'include'
          AND latest_override.decision = 'include' THEN dmarc_row.count
         ELSE 0 END), 0) AS operator_included_messages,
       COALESCE(SUM(CASE
         WHEN report.authenticity_effective_disposition = 'include'
          AND (latest_override.decision IS NULL OR latest_override.decision <> 'include')
           THEN dmarc_row.count
         ELSE 0 END), 0) AS authentically_included_messages
     FROM report
     LEFT JOIN dmarc_row
       ON dmarc_row.tenant_id = report.tenant_id
      AND dmarc_row.report_id = report.id
     LEFT JOIN report_authenticity_override AS latest_override
       ON latest_override.tenant_id = report.tenant_id
      AND latest_override.report_id = report.id
      AND latest_override.commit_order = (
        SELECT MAX(history.commit_order)
        FROM report_authenticity_override AS history
        WHERE history.tenant_id = report.tenant_id
          AND history.report_id = report.id
      )
     WHERE report.tenant_id = ? AND report.policy_domain = ?
       AND report.report_type = 'dmarc-aggregate'
       AND (report.authenticity_effective_disposition IS NULL
         OR report.authenticity_effective_disposition = 'include')`,
    [domain],
  ).first()) as {
    message_count?: number | null;
    report_count?: number | null;
    positive_record_report_count?: number | null;
    detail_row_count?: number | null;
    authentically_included_messages?: number | null;
    operator_included_messages?: number | null;
    unassessed_messages?: number | null;
  } | null;
  const observedMessageCount = safeNonNegativeInteger(row?.message_count);
  const reportCount = safeNonNegativeInteger(row?.report_count) ?? 0;
  const positiveRecordReportCount = safeNonNegativeInteger(row?.positive_record_report_count) ?? 0;
  const detailRowCount = safeNonNegativeInteger(row?.detail_row_count) ?? 0;
  const evidenceAvailability: EvidenceAvailability =
    detailRowCount > 0
      ? "available"
      : positiveRecordReportCount > 0
        ? "retention-expired"
        : reportCount > 0
          ? "available"
          : "never-received";
  return {
    observedMessageCount,
    evidenceAvailability,
    inclusionMessageCounts: {
      authenticallyIncluded: safeNonNegativeInteger(row?.authentically_included_messages) ?? 0,
      operatorIncluded: safeNonNegativeInteger(row?.operator_included_messages) ?? 0,
      unassessed: safeNonNegativeInteger(row?.unassessed_messages) ?? 0,
    },
  };
}

function safeNonNegativeInteger(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

type IngestAddressState = "active" | "inactive" | "removed";

function ingestAddressIdentity(
  domain: string,
  ingestMode: IngestMode,
  reportToken: string,
): {
  readonly kind: "central-token" | "per-zone-domain";
  readonly key: string;
} {
  return ingestMode === "central"
    ? { kind: "central-token", key: reportToken }
    : { kind: "per-zone-domain", key: domain };
}

function ingestAddressUpsert(
  database: TenantDatabase,
  tenantId: string,
  domain: string,
  ingestMode: IngestMode,
  reportToken: string,
  state: IngestAddressState,
  updatedAt: string,
): TenantStatement {
  const address = ingestAddressIdentity(domain, ingestMode, reportToken);
  return prepareTenantScoped(
    database,
    tenantId,
    `INSERT INTO ingest_address (
       tenant_id, policy_domain, ingest_mode, address_kind, address_key,
       state, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id, policy_domain, address_kind, address_key)
     DO UPDATE SET ingest_mode = excluded.ingest_mode,
                   state = excluded.state,
                   updated_at = excluded.updated_at`,
    [domain, ingestMode, address.kind, address.key, state, updatedAt, updatedAt],
  );
}

function noReportRuleReconcile(
  database: TenantDatabase,
  tenantId: string,
  domain: string,
  createdAt: string,
): TenantStatement {
  const config = JSON.stringify({
    configVersion: 1,
    delivery: "digest",
    scope: [domain],
    channelIds: [],
    threshold: 1,
    evaluationIntervalSeconds: 3_600,
    dedupeWindowSeconds: 86_400,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: {
      severity: "warn",
      expectedReportIntervalSeconds: 86_400,
    },
  });
  return prepareTenantScoped(
    database,
    tenantId,
    `INSERT INTO alert_rule (
       tenant_id, rule_type, subject_domain, config_json, is_enabled,
       created_at, updated_at
     )
     SELECT ?1, 'no-report', ?2, ?3, 0, ?4, ?4
     WHERE NOT EXISTS (
       SELECT 1 FROM alert_rule
       WHERE tenant_id = ?1 AND rule_type = 'no-report' AND subject_domain = ?2
     )`,
    [domain, config, createdAt],
  );
}

function pipelineQuietRuleReconcile(
  database: TenantDatabase,
  tenantId: string,
  createdAt: string,
): TenantStatement {
  const config = JSON.stringify({
    configVersion: 1,
    delivery: "immediate",
    scope: "all",
    channelIds: [],
    threshold: 1,
    evaluationIntervalSeconds: 3_600,
    dedupeWindowSeconds: 86_400,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: { severity: "critical" },
  });
  return prepareTenantScoped(
    database,
    tenantId,
    `INSERT INTO alert_rule (
       tenant_id, rule_type, subject_domain, config_json, is_enabled,
       created_at, updated_at
     )
     SELECT ?1, 'ingest-pipeline-quiet', NULL, ?2, 0, ?3, ?3
     WHERE NOT EXISTS (
       SELECT 1 FROM alert_rule
       WHERE tenant_id = ?1 AND rule_type = 'ingest-pipeline-quiet'
     )`,
    [config, createdAt],
  );
}

function wave24RuleReconcile(
  database: TenantDatabase,
  tenantId: string,
  domain: string,
  createdAt: string,
): readonly TenantStatement[] {
  return [
    "lookalike",
    "bimi-expiry",
    "registration-change",
    "dependency-failure",
    "lockdown-drift",
    "dkim-selector-health",
    "mx-tls-expiry",
    "spf-budget-exhausted",
  ].map((ruleType) => {
    const config = JSON.stringify({
      configVersion: 1,
      delivery: ["dkim-selector-health", "mx-tls-expiry", "spf-budget-exhausted"].includes(ruleType)
        ? "immediate"
        : "digest",
      scope: [domain],
      channelIds: [],
      threshold: 1,
      evaluationIntervalSeconds: 86_400,
      dedupeWindowSeconds: 86_400,
      baselineWindowDays: null,
      comparisonWindowDays: null,
      suppressions: [],
      parameters: { severity: "warn" },
    });
    return prepareTenantScoped(
      database,
      tenantId,
      `INSERT INTO alert_rule (
         tenant_id, rule_type, subject_domain, config_json, is_enabled,
         created_at, updated_at
       )
       SELECT ?1, ?2, ?3, ?4, 0, ?5, ?5
       WHERE NOT EXISTS (
         SELECT 1 FROM alert_rule
         WHERE tenant_id = ?1 AND rule_type = ?2 AND subject_domain = ?3
       )`,
      [ruleType, domain, config, createdAt],
    );
  });
}

function wave27InboundRuleReconcile(
  database: TenantDatabase,
  tenantId: string,
  domain: string,
  createdAt: string,
): readonly TenantStatement[] {
  return INBOUND_ALERT_RULE_DEFAULTS.map((definition) => {
    const domainScoped = definition.ruleType === "inbound-spoof-observed";
    const subjectDomain = domainScoped ? domain : null;
    const config = JSON.stringify({
      ...definition.config,
      scope: domainScoped ? [domain] : "all",
    });
    return prepareTenantScoped(
      database,
      tenantId,
      `INSERT INTO alert_rule (
         tenant_id, rule_type, subject_domain, config_json, is_enabled,
         created_at, updated_at
       )
       SELECT ?1, ?2, ?3, ?4, 0, ?5, ?5
       WHERE NOT EXISTS (
         SELECT 1 FROM alert_rule
         WHERE tenant_id = ?1 AND rule_type = ?2 AND subject_domain IS ?3
       )`,
      [definition.ruleType, subjectDomain, config, createdAt],
    );
  });
}

function atomicBatch(
  database: TenantDatabase,
  statements: readonly TenantStatement[],
): Promise<readonly unknown[]> {
  if (database.batch === undefined) {
    throw new Error("Monitored-domain mutation requires atomic D1 batch support.");
  }
  return database.batch(statements);
}

function batchChanges(result: unknown): number {
  if (
    typeof result !== "object" ||
    result === null ||
    !("meta" in result) ||
    typeof result.meta !== "object" ||
    result.meta === null ||
    !("changes" in result.meta) ||
    typeof result.meta.changes !== "number"
  ) {
    return 0;
  }
  return result.meta.changes;
}

export async function removeMonitoredDomain(
  database: TenantDatabase,
  tenantId: string,
  domain: string,
  updatedAt: string,
  options: SnapshotPurgeOptions,
  enqueue?: TenantStatement,
): Promise<boolean> {
  const existing = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT (SELECT COUNT(*) FROM domain_dns_snapshot
         WHERE tenant_id = ?1 AND domain = ?2) AS snapshots
       FROM monitored_domain WHERE tenant_id = ?1 AND domain = ?2`,
    [domain],
  ).first();
  if (existing === null) return false;
  const count = Number((existing as { snapshots?: number }).snapshots ?? 0);
  const statements = [
    ...snapshotPurgeStatements(database, tenantId, domain, count, options),
    prepareTenantScoped(
      database,
      tenantId,
      `UPDATE ingest_address
           SET state = 'removed', updated_at = ?2
           WHERE tenant_id = ?1 AND policy_domain = ?3
             AND state IN ('active', 'inactive')`,
      [updatedAt, domain],
    ),
    prepareTenantScoped(
      database,
      tenantId,
      `UPDATE alert_rule
           SET is_enabled = 0, updated_at = ?2
           WHERE tenant_id = ?1 AND subject_domain = ?3`,
      [updatedAt, domain],
    ),
    prepareTenantScoped(
      database,
      tenantId,
      `UPDATE export_schedule
           SET enabled = 0, updated_at = ?2
           WHERE tenant_id = ?1 AND scope_kind = 'policy-domain' AND policy_domain = ?3`,
      [updatedAt, domain],
    ),
    prepareTenantScoped(
      database,
      tenantId,
      `DELETE FROM dkim_selector_provenance
           WHERE tenant_id = ? AND policy_domain = ?`,
      [domain],
    ),
    prepareTenantScoped(
      database,
      tenantId,
      `DELETE FROM domain_change
           WHERE tenant_id = ? AND domain = ?`,
      [domain],
    ),
    // No FK links the current policy to its domain; a leftover row without its version
    // history would make a re-added domain unservable.
    prepareTenantScoped(
      database,
      tenantId,
      `DELETE FROM mta_sts_policy WHERE tenant_id = ? AND domain = ?`,
      [domain],
    ),
    ...(enqueue === undefined ? [] : [enqueue]),
    prepareTenantScoped(
      database,
      tenantId,
      `
            DELETE FROM monitored_domain
            WHERE tenant_id = ? AND domain = ?
          `,
      [domain],
    ),
  ];
  const results = await atomicBatch(database, statements);
  return batchChanges(results[results.length - 1]) > 0;
}
