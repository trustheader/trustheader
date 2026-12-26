import type { RolloutRepository } from "../../api/rollout";
import {
  createD1DomainSnapshotStore,
  type DomainDnsSnapshotStore,
} from "../../data/domain-snapshots";
import { createD1MonitoredDomainStore, type MonitoredDomainStore } from "../../data/domains";
import { addMessages, messageTotalSql } from "../../data/message-counts";
import { prepareTenantScoped } from "../../data/tenant";
import type { DomainDnsSnapshot } from "../../domains/snapshot";
import {
  loadPlatformSourceIntelligence,
  type PlatformSpfDataset,
} from "../../enrichment/platform-refresh";
import { createCentralReportAddress } from "../../ingest/addressing";
import type { VersionedR2Bucket } from "../../reference-data/versioned-r2";
import type { ReportInclusionOrigin } from "../../shared/types";
import type { EvidenceAvailability } from "../reports/models";
import { EFFECTIVE_SOURCE_DECISION, sourceDecisionJoins } from "../sources/effective-decision";
import { loadSourceEntities, type SourceEntity, sourceEntityCompliance } from "../sources/entities";
import type { SourceDecision } from "../sources/model";
import type { SenderInventoryInput } from "../sources/onboarding";
import { loadSenderInventoryForRollout } from "../sources/onboarding-repository";
import { createD1SourceDatabase } from "../sources/repository";
import { buildRolloutAssessment } from "./projection";
import type {
  RolloutAssessment,
  RolloutPolicyObservation,
  RolloutReportObservation,
  RolloutSenderRemediationEvidence,
} from "./types";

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
  readonly loadReportEvidenceAvailabilityForDomains?: (
    tenantId: string,
    policyDomains: readonly string[],
  ) => Promise<ReadonlyMap<string, EvidenceAvailability>>;
  readonly loadRemediationEvidence?: (
    tenantId: string,
    policyDomain: string,
    snapshot: DomainDnsSnapshot | null,
  ) => Promise<readonly RolloutSenderRemediationEvidence[]>;
  readonly loadSourceEntities?: (tenantId: string) => Promise<readonly SourceEntity[]>;
  readonly now?: () => Date;
  readonly reportingDomain?: string;
  readonly loadPolicyHistory?: (
    tenantId: string,
    policyDomain: string,
  ) => Promise<readonly RolloutPolicyObservation[]>;
}

export interface RolloutRemediationSourceRow {
  readonly tenantId: string;
  readonly sourceIp: string;
  readonly providerKey: string | null;
  readonly decision: SourceDecision | null;
  readonly dkimDomain: string | null;
  readonly dkimSelector: string | null;
  readonly inclusionOrigin?: ReportInclusionOrigin;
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
  readonly inclusion_origin: ReportInclusionOrigin;
  readonly disposition: string | null;
}

interface RolloutReportEvidenceRow {
  readonly tenant_id: string;
  readonly policy_domain: string;
  readonly report_count: number;
  readonly positive_record_report_count: number;
  readonly detail_row_count: number;
}

const ROLLOUT_EVIDENCE_DOMAIN_CHUNK_SIZE = 80;
const ROLLOUT_OBSERVATION_WINDOW_SECONDS = 90 * 24 * 60 * 60;

export function createD1RolloutRepository(
  database: D1Database,
  referenceData?: VersionedR2Bucket,
  now?: () => Date,
  reportingDomain?: string,
): RolloutRepository {
  const sourceDatabase = createD1SourceDatabase(database);
  return {
    load(tenantId) {
      let platformDatasetPromise: Promise<PlatformSpfDataset | null> | undefined;
      const loadPlatformDataset = () => {
        if (referenceData === undefined) return Promise.resolve(null);
        platformDatasetPromise ??= loadPlatformSourceIntelligence({ bucket: referenceData });
        return platformDatasetPromise;
      };
      const observationCutoffSeconds =
        Math.floor((now ?? (() => new Date()))().getTime() / 1_000) -
        ROLLOUT_OBSERVATION_WINDOW_SECONDS;
      const repo = createRolloutRepository({
        domains: createD1MonitoredDomainStore(database),
        snapshots: createD1DomainSnapshotStore(database),
        loadInventory: (scopeTenantId, policyDomain) =>
          loadSenderInventoryForRollout(sourceDatabase, scopeTenantId, policyDomain),
        loadReportObservations: (scopeTenantId, policyDomain) =>
          loadD1ReportObservations(database, scopeTenantId, policyDomain, observationCutoffSeconds),
        loadReportObservationsForDomains: (scopeTenantId, policyDomains) =>
          loadD1ReportObservationsForDomains(
            database,
            scopeTenantId,
            policyDomains,
            observationCutoffSeconds,
          ),
        loadReportEvidenceAvailabilityForDomains: (scopeTenantId, policyDomains) =>
          loadD1ReportEvidenceAvailabilityForDomains(database, scopeTenantId, policyDomains),
        loadRemediationEvidence: (scopeTenantId, policyDomain, snapshot) =>
          loadD1RolloutRemediationEvidence(
            database,
            loadPlatformDataset,
            scopeTenantId,
            policyDomain,
            snapshot,
          ),
        loadSourceEntities: (scopeTenantId) => loadSourceEntities(sourceDatabase, scopeTenantId),
        loadPolicyHistory: (scopeTenantId, policyDomain) =>
          loadD1PolicyHistory(database, scopeTenantId, policyDomain),
        ...(reportingDomain === undefined ? {} : { reportingDomain }),
        ...(now === undefined ? {} : { now }),
      });
      return repo.load(tenantId);
    },
  };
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
      const reportEvidenceAvailabilityByDomain =
        dependencies.loadReportEvidenceAvailabilityForDomains === undefined
          ? null
          : await dependencies.loadReportEvidenceAvailabilityForDomains(
              tenantId,
              domains.map(({ domain }) => domain),
            );
      const assessments: RolloutAssessment[] = [];
      const sourceEntities = (await dependencies.loadSourceEntities?.(tenantId)) ?? null;
      for (const domain of domains) {
        const inventory = await dependencies.loadInventory(tenantId, domain.domain);
        if (inventory === null) continue;
        const snapshot = await dependencies.snapshots.latest(tenantId, domain.domain);
        const records =
          snapshot?.records.filter(
            (record) =>
              record.recordKind === "dmarc" && record.state === "present" && record.value !== null,
          ) ?? [];
        const policyHistory =
          (await dependencies.loadPolicyHistory?.(tenantId, domain.domain)) ?? [];
        const absent =
          snapshot !== null &&
          snapshot.records.some((record) => record.recordKind === "dmarc") &&
          snapshot.records
            .filter((record) => record.recordKind === "dmarc")
            .every((record) => record.state === "absent");
        const reportingAddress = !absent
          ? undefined
          : domain.ingest_mode === "per-zone"
            ? `dmarc@${domain.domain}`
            : dependencies.reportingDomain
              ? createCentralReportAddress(domain.report_token, dependencies.reportingDomain)
              : undefined;
        const reportObservations =
          reportObservationsByDomain === null
            ? await dependencies.loadReportObservations(tenantId, domain.domain)
            : (reportObservationsByDomain.get(domain.domain) ?? []);
        const reportEvidenceAvailability =
          reportEvidenceAvailabilityByDomain?.get(domain.domain) ??
          (reportObservations.length === 0 ? "never-received" : "available");
        const remediationEvidence =
          (await dependencies.loadRemediationEvidence?.(tenantId, domain.domain, snapshot)) ?? [];
        assessments.push(
          buildRolloutAssessment({
            policyDomain: domain.domain,
            inventory,
            reportObservations,
            reportEvidenceAvailability,
            currentPolicy: {
              record: records.length === 1 ? (records[0]?.value ?? "") : "",
              observedAt: snapshot?.observedAt ?? domain.added_at,
              absent,
            },
            policyHistory,
            ...(reportingAddress === undefined ? {} : { reportingAddress }),
            now: rolloutCurrentTimestamp(dependencies.now?.() ?? new Date()),
            delegation: { configured: false },
            remediationEvidence,
            ...(sourceEntities === null
              ? {}
              : {
                  sourceEntities: sourceEntitiesForInventory(sourceEntities, inventory),
                }),
          }),
        );
      }
      return Object.freeze(assessments);
    },
  };
}

interface PolicyHistoryRow {
  readonly tenant_id: string;
  readonly domain: string;
  readonly id: string;
  readonly observed_at: string;
  readonly state: string | null;
  readonly value: string | null;
}

/** Bounded recent observations; stage age is the earliest contiguous stored evidence, not a publication date. */
async function loadD1PolicyHistory(
  database: D1Database,
  tenantId: string,
  policyDomain: string,
): Promise<readonly RolloutPolicyObservation[]> {
  const result = await prepareTenantScoped(
    database,
    tenantId,
    `
    SELECT snapshot.tenant_id, snapshot.domain, snapshot.id, snapshot.observed_at,
           record.state, record.value
    FROM (
      SELECT tenant_id, domain, id, observed_at FROM domain_dns_snapshot
      WHERE tenant_id = ? AND domain = ?
      ORDER BY observed_at DESC, id DESC LIMIT 100
    ) AS snapshot
    LEFT JOIN domain_dns_snapshot_record AS record
      ON record.tenant_id = snapshot.tenant_id AND record.snapshot_id = snapshot.id
      AND record.record_kind = 'dmarc'
    ORDER BY snapshot.observed_at, snapshot.id, record.answer_index`,
    [policyDomain],
  ).all();
  const grouped = new Map<string, PolicyHistoryRow[]>();
  for (const row of result.results as PolicyHistoryRow[]) {
    if (row.tenant_id !== tenantId || row.domain !== policyDomain)
      throw new Error("rollout policy history read crossed its domain boundary");
    grouped.set(row.id, [...(grouped.get(row.id) ?? []), row]);
  }
  return Object.freeze(
    [...grouped.values()].flatMap((rows) => {
      // A lookup gap is not an observed policy transition; keep actual invalid records as boundaries.
      if (rows.some((row) => row.state === null || row.state === "unresolved")) return [];
      const first = rows[0];
      if (first === undefined) throw new Error("rollout policy history is empty");
      const present = rows.filter((row) => row.state === "present" && row.value !== null);
      return [
        Object.freeze({
          observedAt: first.observed_at,
          record:
            present.length === 1 && rows.every((row) => row.state === "present")
              ? (present[0]?.value ?? "")
              : "",
          absent: rows.every((row) => row.state === "absent"),
        }),
      ];
    }),
  );
}

function sourceEntitiesForInventory(
  entities: readonly SourceEntity[],
  inventory: SenderInventoryInput,
): readonly SourceEntity[] {
  const sources = new Map(inventory.sources.map((source) => [source.sourceIp, source]));
  return Object.freeze(
    entities.flatMap((entity) => {
      const addresses = entity.addresses.flatMap((address) => {
        const source = sources.get(address.ip);
        if (source === undefined) return [];
        return [
          Object.freeze({
            ...address,
            messageCount: source.messageCount,
            passingMessages: source.authentication === "pass" ? source.messageCount : 0,
          }),
        ];
      });
      if (addresses.length === 0) return [];
      const messageCount = addresses.reduce(
        (sum, address) => addMessages(sum, address.messageCount),
        0,
      );
      const passingMessages = addresses.reduce(
        (sum, address) => addMessages(sum, address.passingMessages),
        0,
      );
      return [
        Object.freeze({
          ...entity,
          messageCount,
          compliancePercent: sourceEntityCompliance(passingMessages, messageCount),
          addresses: Object.freeze(addresses),
        }),
      ];
    }),
  );
}

function rolloutCurrentTimestamp(value: Date): string {
  if (!Number.isFinite(value.getTime())) {
    throw new Error("rollout current time is invalid");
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
  readonly inclusion_origin: ReportInclusionOrigin;
}

async function loadD1RolloutRemediationEvidence(
  database: D1Database,
  loadPlatformDataset: () => Promise<PlatformSpfDataset | null>,
  tenantId: string,
  policyDomain: string,
  snapshot: DomainDnsSnapshot | null,
): Promise<readonly RolloutSenderRemediationEvidence[]> {
  const result = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT
       row.tenant_id, row.source_ip, source.provider_key,
       ${EFFECTIVE_SOURCE_DECISION} AS decision,
       LOWER(TRIM(auth.domain)) AS dkim_domain,
       LOWER(TRIM(auth.selector)) AS dkim_selector
       , CASE
           WHEN report.authenticity_effective_disposition IS NULL THEN 'unassessed'
           WHEN latest_override.decision = 'include' THEN 'operator-included'
           ELSE 'authentically-included'
         END AS inclusion_origin
     FROM dmarc_row AS row
     INNER JOIN report
       ON report.tenant_id = row.tenant_id
      AND report.id = row.report_id
     LEFT JOIN report_authenticity_override AS latest_override
       ON latest_override.tenant_id = report.tenant_id
      AND latest_override.report_id = report.id
      AND latest_override.commit_order = (
        SELECT MAX(history.commit_order)
        FROM report_authenticity_override AS history
        WHERE history.tenant_id = report.tenant_id
          AND history.report_id = report.id
      )
     LEFT JOIN source
       ON source.tenant_id = row.tenant_id
      AND source.ip = row.source_ip
     ${sourceDecisionJoins("row.tenant_id", "row.source_ip")}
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
       named_decision.decision, LOWER(TRIM(auth.domain)), LOWER(TRIM(auth.selector)), inclusion_origin
     ORDER BY row.source_ip, dkim_domain, dkim_selector, inclusion_origin`,
    [policyDomain],
  ).all();
  const rows = result.results as RolloutRemediationSourceDatabaseRow[];
  if (rows.some((row) => row.tenant_id !== tenantId)) {
    throw new Error("rollout remediation read returned a foreign tenant row");
  }
  const platformDataset = await loadPlatformDataset();
  return buildRolloutRemediationEvidence(
    rows.map((row) => ({
      tenantId: row.tenant_id,
      sourceIp: row.source_ip,
      providerKey: row.provider_key,
      decision: row.decision,
      dkimDomain: row.dkim_domain,
      dkimSelector: row.dkim_selector,
      inclusionOrigin: row.inclusion_origin,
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
        const decisions = new Set(sourceRows.map((row) => row.decision ?? "uncategorized"));
        const providerKeys = new Set(
          sourceRows
            .map((row) => row.providerKey)
            .filter((value): value is string => value !== null),
        );
        if (decisions.size !== 1 || providerKeys.size > 1) {
          return [];
        }
        const decision = [...decisions][0] ?? "uncategorized";
        const providerKey = [...providerKeys][0];
        const platform = providerKey === undefined ? undefined : platformByKey.get(providerKey);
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
                    guidanceUrl: platform.guidanceUrl,
                    spfInclude: platform.spfInclude,
                    snapshotRefreshedAt: platformDataset.refreshedAt,
                    verifiedAtRuntime: platform.verifiedAtRuntime,
                  }),
            dkimRecords,
            reportInclusionOrigins: Object.freeze(
              [...new Set(sourceRows.map((row) => row.inclusionOrigin ?? "unassessed"))].sort(),
            ),
          }),
        ];
      }),
  );
}

function storedDkimRecords(
  rows: readonly RolloutRemediationSourceRow[],
  snapshot: DomainDnsSnapshot | null,
): readonly RolloutSenderRemediationEvidence["dkimRecords"][number][] {
  if (snapshot === null) return Object.freeze([]);
  const lookupNames = new Set(
    rows.flatMap((row) =>
      row.dkimDomain === null || row.dkimSelector === null
        ? []
        : [
            `${row.dkimSelector.trim().toLowerCase()}._domainkey.${row.dkimDomain
              .trim()
              .replace(/\.$/, "")
              .toLowerCase()}`,
          ],
    ),
  );
  const records = [...lookupNames].sort().flatMap((lookupName) => {
    const candidates = snapshot.records.filter(
      (record) =>
        record.recordKind === "dkim" &&
        record.recordType === "TXT" &&
        record.lookupName.toLowerCase() === lookupName,
    );
    if (
      candidates.length !== 1 ||
      candidates[0]?.state !== "present" ||
      candidates[0].value === null ||
      candidates[0].value.trim() === ""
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
  sinceEpochSeconds: number,
): Promise<readonly RolloutReportObservation[]> {
  const rows = await loadD1ReportObservationRows(
    database,
    tenantId,
    sinceEpochSeconds,
    policyDomain,
  );
  return Object.freeze(rows.map(rolloutReportObservation));
}

async function loadD1ReportObservationsForDomains(
  database: D1Database,
  tenantId: string,
  policyDomains: readonly string[],
  sinceEpochSeconds: number,
): Promise<ReadonlyMap<string, readonly RolloutReportObservation[]>> {
  const requested = new Set(policyDomains);
  const grouped = new Map<string, RolloutReportObservation[]>();
  for (const policyDomain of requested) grouped.set(policyDomain, []);
  if (requested.size === 0) return grouped;
  const rows = await loadD1ReportObservationRows(database, tenantId, sinceEpochSeconds);
  for (const row of rows) {
    if (!requested.has(row.policy_domain)) continue;
    grouped.get(row.policy_domain)?.push(rolloutReportObservation(row));
  }
  return new Map(
    [...grouped].map(([policyDomain, observations]) => [policyDomain, Object.freeze(observations)]),
  );
}

async function loadD1ReportEvidenceAvailabilityForDomains(
  database: D1Database,
  tenantId: string,
  policyDomains: readonly string[],
): Promise<ReadonlyMap<string, EvidenceAvailability>> {
  const requested = new Set(policyDomains);
  const availability = new Map<string, EvidenceAvailability>(
    [...requested].map((policyDomain) => [policyDomain, "never-received"]),
  );
  if (requested.size === 0) return availability;
  const domainList = [...requested];
  for (let offset = 0; offset < domainList.length; offset += ROLLOUT_EVIDENCE_DOMAIN_CHUNK_SIZE) {
    const chunk = domainList.slice(offset, offset + ROLLOUT_EVIDENCE_DOMAIN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const result = await prepareTenantScoped(
      database,
      tenantId,
      `SELECT
         report.tenant_id, report.policy_domain,
         COUNT(report.id) AS report_count,
         SUM(CASE WHEN report.record_count > 0 THEN 1 ELSE 0 END) AS positive_record_report_count,
         COUNT(row.id) AS detail_row_count
       FROM report
       LEFT JOIN dmarc_row AS row
         ON row.tenant_id = report.tenant_id AND row.report_id = report.id
       WHERE report.tenant_id = ?
         AND report.policy_domain IN (${placeholders})
         AND report.report_type = 'dmarc-aggregate'
         AND (report.authenticity_effective_disposition IS NULL
           OR report.authenticity_effective_disposition = 'include')
       GROUP BY report.tenant_id, report.policy_domain`,
      chunk,
    ).all();
    for (const row of result.results as RolloutReportEvidenceRow[]) {
      if (row.tenant_id !== tenantId || !requested.has(row.policy_domain)) {
        throw new Error("rollout report evidence read returned an unexpected row");
      }
      if (
        !Number.isSafeInteger(row.report_count) ||
        !Number.isSafeInteger(row.positive_record_report_count) ||
        !Number.isSafeInteger(row.detail_row_count) ||
        row.report_count < 0 ||
        row.positive_record_report_count < 0 ||
        row.detail_row_count < 0
      ) {
        throw new Error("rollout report evidence read returned invalid counts");
      }
      availability.set(
        row.policy_domain,
        row.detail_row_count > 0
          ? "available"
          : row.positive_record_report_count > 0
            ? "retention-expired"
            : row.report_count > 0
              ? "available"
              : "never-received",
      );
    }
  }
  return availability;
}

async function loadD1ReportObservationRows(
  database: D1Database,
  tenantId: string,
  sinceEpochSeconds: number,
  policyDomain?: string,
): Promise<readonly RolloutReportRow[]> {
  const policyFilter = policyDomain === undefined ? "" : "AND report.policy_domain = ?";
  const result = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT
       row.tenant_id, report.policy_domain, row.source_ip,
       source.provider_key, source.as_org,
       ${messageTotalSql("row.count")} AS message_count,
       row.dkim_evaluated, row.spf_evaluated, row.disposition,
       report.period_start, report.period_end,
       CASE
         WHEN report.authenticity_effective_disposition IS NULL THEN 'unassessed'
         WHEN latest_override.decision = 'include' THEN 'operator-included'
         ELSE 'authentically-included'
       END AS inclusion_origin
     FROM dmarc_row AS row
     INNER JOIN report
       ON report.tenant_id = row.tenant_id
      AND report.id = row.report_id
     LEFT JOIN report_authenticity_override AS latest_override
       ON latest_override.tenant_id = report.tenant_id
      AND latest_override.report_id = report.id
      AND latest_override.commit_order = (
        SELECT MAX(history.commit_order)
        FROM report_authenticity_override AS history
        WHERE history.tenant_id = report.tenant_id
          AND history.report_id = report.id
      )
     LEFT JOIN source
       ON source.tenant_id = row.tenant_id
      AND source.ip = row.source_ip
     WHERE row.tenant_id = ?
       AND report.period_end >= ?
       ${policyFilter}
       AND report.report_type = 'dmarc-aggregate'
       AND (report.authenticity_effective_disposition IS NULL
         OR report.authenticity_effective_disposition = 'include')
     GROUP BY
       row.tenant_id, report.policy_domain, row.source_ip,
       source.provider_key, source.as_org,
       row.dkim_evaluated, row.spf_evaluated, row.disposition,
       report.period_start, report.period_end, inclusion_origin
     ORDER BY report.period_end, row.source_ip, inclusion_origin`,
    policyDomain === undefined ? [sinceEpochSeconds] : [sinceEpochSeconds, policyDomain],
  ).all();
  const rows = result.results as RolloutReportRow[];
  if (rows.some((row) => row.tenant_id !== tenantId)) {
    throw new Error("rollout report read returned a foreign tenant row");
  }
  return rows;
}

function rolloutReportObservation(row: RolloutReportRow): RolloutReportObservation {
  return Object.freeze({
    sourceIp: row.source_ip,
    providerName: row.provider_key ?? row.as_org,
    messageCount: row.message_count,
    dkimEvaluated: row.dkim_evaluated,
    spfEvaluated: row.spf_evaluated,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    inclusionOrigin: row.inclusion_origin,
    disposition: row.disposition,
  });
}
