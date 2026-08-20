import {
  createD1MonitoredDomainStore,
  type MonitoredDomainStore,
} from '../../data/domains';
import {
  createD1DomainSnapshotStore,
  type DomainDnsSnapshotStore,
} from '../../data/domain-snapshots';
import type { DomainDnsSnapshot } from '../../domains/snapshot';
import {
  loadPlatformSourceIntelligence,
  type PlatformSpfDataset,
} from '../../enrichment/platform-refresh';
import type { VersionedR2Bucket } from '../../reference-data/versioned-r2';
import { prepareTenantScoped } from '../../data/tenant';
import type { RolloutRepository } from '../../api/rollout';
import { createD1SourceDatabase } from '../sources/repository';
import { loadSenderInventoryForRollout } from '../sources/onboarding-repository';
import type { SenderInventoryInput } from '../sources/onboarding';
import type { SourceDecision } from '../sources/model';
import type {
  RolloutAssessment,
  RolloutReportObservation,
  RolloutSenderRemediationEvidence,
} from './types';
import { buildRolloutAssessment } from './projection';

export interface RolloutRepositoryDependencies {
  readonly domains: MonitoredDomainStore;
  readonly snapshots: DomainDnsSnapshotStore;
  readonly loadInventory: (
    tenantId: string,
    policyDomain: string,
  ) => Promise<SenderInventoryInput | null>;
  readonly loadReportObservations: (
    tenantId: string,
    policyDomain: string,
  ) => Promise<readonly RolloutReportObservation[]>;
  readonly loadReportObservationsForDomains?: (
    tenantId: string,
    policyDomains: readonly string[],
  ) => Promise<ReadonlyMap<string, readonly RolloutReportObservation[]>>;
  readonly loadRemediationEvidence?: (
    tenantId: string,
    policyDomain: string,
    snapshot: DomainDnsSnapshot | null,
  ) => Promise<readonly RolloutSenderRemediationEvidence[]>;
  readonly now?: () => Date;
}

export interface RolloutRemediationSourceRow {
  readonly tenantId: string;
  readonly sourceIp: string;
  readonly providerKey: string | null;
  readonly decision: SourceDecision | null;
  readonly dkimDomain: string | null;
  readonly dkimSelector: string | null;
}

interface RolloutReportRow {
  readonly tenant_id: string;
  readonly policy_domain: string;
  readonly source_ip: string;
  readonly provider_key: string | null;
  readonly as_org: string | null;
  readonly message_count: number;
  readonly dkim_evaluated: string;
  readonly spf_evaluated: string;
  readonly period_start: number;
  readonly period_end: number;
}

export function createD1RolloutRepository(
  database: D1Database,
  referenceData?: VersionedR2Bucket,
  now?: () => Date,
): RolloutRepository {
  const sourceDatabase = createD1SourceDatabase(database);
  return createRolloutRepository({
    domains: createD1MonitoredDomainStore(database),
    snapshots: createD1DomainSnapshotStore(database),
    loadInventory: (tenantId, policyDomain) =>
      loadSenderInventoryForRollout(sourceDatabase, tenantId, policyDomain),
    loadReportObservations: (tenantId, policyDomain) =>
      loadD1ReportObservations(database, tenantId, policyDomain),
    loadReportObservationsForDomains: (tenantId, policyDomains) =>
      loadD1ReportObservationsForDomains(database, tenantId, policyDomains),
    loadRemediationEvidence: (tenantId, policyDomain, snapshot) =>
      loadD1RolloutRemediationEvidence(
        database,
        referenceData,
        tenantId,
        policyDomain,
        snapshot,
      ),
    ...(now === undefined ? {} : { now }),
  });
}

export function createRolloutRepository(
  dependencies: RolloutRepositoryDependencies,
): RolloutRepository {
  return {
    async load(tenantId) {
      const domains = await dependencies.domains.list(tenantId);
      const reportObservationsByDomain =
        dependencies.loadReportObservationsForDomains === undefined
          ? null
          : await dependencies.loadReportObservationsForDomains(
              tenantId,
              domains.map(({ domain }) => domain),
            );
      const assessments: RolloutAssessment[] = [];
      for (const domain of domains) {
        const inventory = await dependencies.loadInventory(
          tenantId,
          domain.domain,
        );
        if (inventory === null) continue;
        const snapshot = await dependencies.snapshots.latest(
          tenantId,
          domain.domain,
        );
        const records =
          snapshot?.records.filter(
            (record) =>
              record.recordKind === 'dmarc' &&
              record.state === 'present' &&
              record.value !== null,
          ) ?? [];
        const reportObservations =
          reportObservationsByDomain === null
            ? await dependencies.loadReportObservations(tenantId, domain.domain)
            : (reportObservationsByDomain.get(domain.domain) ?? []);
        const remediationEvidence =
          (await dependencies.loadRemediationEvidence?.(
            tenantId,
            domain.domain,
            snapshot,
          )) ?? [];
        assessments.push(
          buildRolloutAssessment({
            policyDomain: domain.domain,
            inventory,
            reportObservations,
            currentPolicy: {
              record: records.length === 1 ? (records[0]?.value ?? '') : '',
              observedAt: snapshot?.observedAt ?? domain.added_at,
            },
            now: rolloutCurrentTimestamp(dependencies.now?.() ?? new Date()),
            delegation: { configured: false },
            remediationEvidence,
          }),
        );
      }
      return Object.freeze(assessments);
    },
  };
}

function rolloutCurrentTimestamp(value: Date): string {
  if (!Number.isFinite(value.getTime())) {
    throw new Error('rollout current time is invalid');
  }
  return value.toISOString();
}

interface RolloutRemediationSourceDatabaseRow {
  readonly tenant_id: string;
  readonly source_ip: string;
  readonly provider_key: string | null;
  readonly decision: SourceDecision | null;
  readonly dkim_domain: string | null;
  readonly dkim_selector: string | null;
}

async function loadD1RolloutRemediationEvidence(
  database: D1Database,
  referenceData: VersionedR2Bucket | undefined,
  tenantId: string,
  policyDomain: string,
  snapshot: DomainDnsSnapshot | null,
): Promise<readonly RolloutSenderRemediationEvidence[]> {
  const result = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT
       row.tenant_id, row.source_ip, source.provider_key, decision.decision,
       LOWER(TRIM(auth.domain)) AS dkim_domain,
       LOWER(TRIM(auth.selector)) AS dkim_selector
     FROM dmarc_row AS row
     INNER JOIN report
       ON report.tenant_id = row.tenant_id
      AND report.id = row.report_id
     LEFT JOIN source
       ON source.tenant_id = row.tenant_id
      AND source.ip = row.source_ip
     LEFT JOIN source_decision AS decision
       ON decision.tenant_id = row.tenant_id
      AND decision.source_ip = row.source_ip
     LEFT JOIN dmarc_auth_dkim AS auth
       ON auth.tenant_id = row.tenant_id
      AND auth.dmarc_row_id = row.id
      AND auth.selector IS NOT NULL
      AND TRIM(auth.selector) <> ''
     WHERE row.tenant_id = ?
       AND report.policy_domain = ?
       AND report.report_type = 'dmarc-aggregate'
       AND (report.authenticity_effective_disposition IS NULL
         OR report.authenticity_effective_disposition = 'include')
     GROUP BY
       row.tenant_id, row.source_ip, source.provider_key, decision.decision,
       LOWER(TRIM(auth.domain)), LOWER(TRIM(auth.selector))
     ORDER BY row.source_ip, dkim_domain, dkim_selector`,
    [policyDomain],
  ).all();
  const rows = result.results as RolloutRemediationSourceDatabaseRow[];
  if (rows.some((row) => row.tenant_id !== tenantId)) {
    throw new Error('rollout remediation read returned a foreign tenant row');
  }
  const platformDataset =
    referenceData === undefined
      ? null
      : await loadPlatformSourceIntelligence({ bucket: referenceData });
  return buildRolloutRemediationEvidence(
    rows.map((row) => ({
      tenantId: row.tenant_id,
      sourceIp: row.source_ip,
      providerKey: row.provider_key,
      decision: row.decision,
      dkimDomain: row.dkim_domain,
      dkimSelector: row.dkim_selector,
    })),
    snapshot,
    platformDataset,
  );
}

/**
 * Joins only durable evidence. Provider display labels never match platform
 * entries, and a selector name with more than one stored TXT answer is
 * withheld rather than reduced to an arbitrary winner.
 */
export function buildRolloutRemediationEvidence(
  rows: readonly RolloutRemediationSourceRow[],
  snapshot: DomainDnsSnapshot | null,
  platformDataset: PlatformSpfDataset | null,
): readonly RolloutSenderRemediationEvidence[] {
  const platformByKey = new Map(
    (platformDataset?.entries ?? []).map((entry) => [entry.key, entry]),
  );
  const rowsBySource = new Map<string, RolloutRemediationSourceRow[]>();
  for (const row of rows) {
    const current = rowsBySource.get(row.sourceIp) ?? [];
    current.push(row);
    rowsBySource.set(row.sourceIp, current);
  }

  return Object.freeze(
    [...rowsBySource]
      .sort(([left], [right]) => left.localeCompare(right))
      .flatMap(([sourceIp, sourceRows]) => {
        const decisions = new Set(
          sourceRows.map((row) => row.decision ?? 'unreviewed'),
        );
        const providerKeys = new Set(
          sourceRows
            .map((row) => row.providerKey)
            .filter((value): value is string => value !== null),
        );
        if (decisions.size !== 1 || providerKeys.size > 1) {
          return [];
        }
        const decision = [...decisions][0] ?? 'unreviewed';
        const providerKey = [...providerKeys][0];
        const platform =
          providerKey === undefined
            ? undefined
            : platformByKey.get(providerKey);
        const dkimRecords = storedDkimRecords(sourceRows, snapshot);
        return [
          Object.freeze({
            sourceIp,
            decision,
            platform:
              platform === undefined || platformDataset === null
                ? null
                : Object.freeze({
                    platformKey: platform.key,
                    platformName: platform.name,
                    // The promoted dataset has no official-guidance field.
                    // Keep the distinction explicit instead of inventing a URL.
                    guidanceUrl: null,
                    spfInclude: platform.spfInclude,
                    snapshotRefreshedAt: platformDataset.refreshedAt,
                    verifiedAtRuntime: platform.verifiedAtRuntime,
                  }),
            dkimRecords,
          }),
        ];
      }),
  );
}

function storedDkimRecords(
  rows: readonly RolloutRemediationSourceRow[],
  snapshot: DomainDnsSnapshot | null,
): readonly RolloutSenderRemediationEvidence['dkimRecords'][number][] {
  if (snapshot === null) return Object.freeze([]);
  const lookupNames = new Set(
    rows.flatMap((row) =>
      row.dkimDomain === null || row.dkimSelector === null
        ? []
        : [
            `${row.dkimSelector.trim().toLowerCase()}._domainkey.${row.dkimDomain
              .trim()
              .replace(/\.$/, '')
              .toLowerCase()}`,
          ],
    ),
  );
  const records = [...lookupNames].sort().flatMap((lookupName) => {
    const candidates = snapshot.records.filter(
      (record) =>
        record.recordKind === 'dkim' &&
        record.recordType === 'TXT' &&
        record.lookupName.toLowerCase() === lookupName,
    );
    if (
      candidates.length !== 1 ||
      candidates[0]?.state !== 'present' ||
      candidates[0].value === null ||
      candidates[0].value.trim() === ''
    ) {
      return [];
    }
    return [
      Object.freeze({
        recordName: lookupName,
        recordValue: candidates[0].value,
        observedAt: snapshot.observedAt,
      }),
    ];
  });
  return Object.freeze(records);
}

async function loadD1ReportObservations(
  database: D1Database,
  tenantId: string,
  policyDomain: string,
): Promise<readonly RolloutReportObservation[]> {
  const rows = await loadD1ReportObservationRows(
    database,
    tenantId,
    policyDomain,
  );
  return Object.freeze(rows.map(rolloutReportObservation));
}

async function loadD1ReportObservationsForDomains(
  database: D1Database,
  tenantId: string,
  policyDomains: readonly string[],
): Promise<ReadonlyMap<string, readonly RolloutReportObservation[]>> {
  const requested = new Set(policyDomains);
  const grouped = new Map<string, RolloutReportObservation[]>();
  for (const policyDomain of requested) grouped.set(policyDomain, []);
  if (requested.size === 0) return grouped;
  const rows = await loadD1ReportObservationRows(database, tenantId);
  for (const row of rows) {
    if (!requested.has(row.policy_domain)) continue;
    grouped.get(row.policy_domain)?.push(rolloutReportObservation(row));
  }
  return new Map(
    [...grouped].map(([policyDomain, observations]) => [
      policyDomain,
      Object.freeze(observations),
    ]),
  );
}

async function loadD1ReportObservationRows(
  database: D1Database,
  tenantId: string,
  policyDomain?: string,
): Promise<readonly RolloutReportRow[]> {
  const policyFilter =
    policyDomain === undefined ? '' : 'AND report.policy_domain = ?';
  const result = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT
       row.tenant_id, report.policy_domain, row.source_ip,
       source.provider_key, source.as_org,
       SUM(row.count) AS message_count,
       row.dkim_evaluated, row.spf_evaluated,
       report.period_start, report.period_end
     FROM dmarc_row AS row
     INNER JOIN report
       ON report.tenant_id = row.tenant_id
      AND report.id = row.report_id
     LEFT JOIN source
       ON source.tenant_id = row.tenant_id
      AND source.ip = row.source_ip
     WHERE row.tenant_id = ?
       ${policyFilter}
       AND report.report_type = 'dmarc-aggregate'
       AND (report.authenticity_effective_disposition IS NULL
         OR report.authenticity_effective_disposition = 'include')
     GROUP BY
       row.tenant_id, report.policy_domain, row.source_ip,
       source.provider_key, source.as_org,
       row.dkim_evaluated, row.spf_evaluated,
       report.period_start, report.period_end
     ORDER BY report.period_end, row.source_ip`,
    policyDomain === undefined ? [] : [policyDomain],
  ).all();
  const rows = result.results as RolloutReportRow[];
  if (rows.some((row) => row.tenant_id !== tenantId)) {
    throw new Error('rollout report read returned a foreign tenant row');
  }
  return rows;
}

function rolloutReportObservation(
  row: RolloutReportRow,
): RolloutReportObservation {
  return Object.freeze({
    sourceIp: row.source_ip,
    providerName: row.provider_key ?? row.as_org,
    messageCount: row.message_count,
    dkimEvaluated: row.dkim_evaluated,
    spfEvaluated: row.spf_evaluated,
    periodStart: row.period_start,
    periodEnd: row.period_end,
  });
}
