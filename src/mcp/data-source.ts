import { createD1PipelineQuietProvider } from "../alerting/evaluators/pipeline-quiet";
import { createAlertRepository, createD1AlertDatabase } from "../alerting/repository";
import {
  createApiAssessmentRepository,
  createApiReportRepository,
  createD1TenantAssessmentStore,
  createD1TenantReportStore,
} from "../api/repository";
import { createD1DomainSnapshotStore } from "../data/domain-snapshots";
import { createD1MonitoredDomainStore } from "../data/domains";
import { messageCountSql, messageTotalSql } from "../data/message-counts";
import { prepareTenantScoped, type TenantDatabase } from "../data/tenant";
import { requiredRecordsFor } from "../domains/records";
import { domainHealthFromSnapshot, verificationFromSnapshot } from "../domains/verification";
import { createD1DiagnosticsRepository } from "../features/diagnostics/repository";
import { createD1HostedBimiRepository } from "../features/hosted-bimi/repository";
import { createD1IncidentRepository } from "../features/incidents/repository";
import { projectOverview } from "../features/overview/projection";
import { createD1OverviewRepository } from "../features/overview/repository";
import { createD1PendingChangeStore } from "../features/pending-changes";
import { summariseAlignmentBuckets } from "../features/reports/projections";
import {
  createD1ReportsFeatureRepository,
  reportConfidenceState,
} from "../features/reports/repository";
import { createD1RolloutRepository } from "../features/rollout/repository";
import { createD1SearchRepository } from "../features/search/repository";
import {
  createD1SourceDatabase,
  loadSourceDecision,
  loadSourceDrilldown,
} from "../features/sources/repository";
import { createD1TlsRptAnalyticsRepository } from "../features/tls/analytics-repository";
import { createD1TlsPolicyEffectivenessRepository } from "../features/tls/policy-effectiveness-repository";
import type { IngestMode } from "../ingest/addressing";
import { createD1MtaStsPolicyRepository } from "../mta-sts/repository";
import { diagnosticsDayWindowFor } from "../storage/diagnostics-counters";
import { record } from "./protocol";
import { sourceEntityDetail, sourcePage, sourceSummaries } from "./source-entities";
import type { McpDataSource } from "./tools";

const DAY_MS = 86_400_000;
const DAY_SECONDS = 86_400;
const OVERVIEW_RANGE_DAYS = 30;
const DIAGNOSTICS_WINDOW_DAYS = 30;

export function createD1McpDataSource(
  database: TenantDatabase,
  options: {
    readonly reportingDomain?: string;
    readonly now?: () => Date;
  } = {},
): McpDataSource {
  const d1 = database as D1Database;
  const now = options.now ?? (() => new Date());
  const reportingDomain = options.reportingDomain?.trim().toLowerCase() || undefined;
  const reports = createApiReportRepository(createD1TenantReportStore(database));
  const reportsFeature = createD1ReportsFeatureRepository(database);
  const assessments = createApiAssessmentRepository(createD1TenantAssessmentStore(database));
  const sourceDatabase = createD1SourceDatabase(d1);
  const alerts = createAlertRepository(createD1AlertDatabase(d1));
  const domains = createD1MonitoredDomainStore(database);
  const snapshots = createD1DomainSnapshotStore(d1);
  const rollout = createD1RolloutRepository(d1, undefined, now, reportingDomain);
  const incidents = createD1IncidentRepository(database);
  const tlsAnalytics = createD1TlsRptAnalyticsRepository(database);
  const tlsEffectiveness = createD1TlsPolicyEffectivenessRepository(database);
  const diagnostics = createD1DiagnosticsRepository(database);
  const pipelineQuiet = createD1PipelineQuietProvider(d1);
  const pendingChanges = createD1PendingChangeStore(database);
  const search = createD1SearchRepository(database);
  const mtaSts = createD1MtaStsPolicyRepository(d1);
  const hostedBimi = createD1HostedBimiRepository(d1);

  return {
    async listDomains(tenantId, limit) {
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, domain, added_at, is_active, intentionally_non_sending
         FROM monitored_domain
         WHERE tenant_id = ?
         ORDER BY is_active DESC, added_at DESC
         LIMIT ?`,
        [limit],
      ).all();
      assertTenantRows(result.results, tenantId, "MCP domain query");
      return result.results;
    },

    async listDomainsPage(tenantId, query) {
      const countRow = await prepareTenantScoped(
        database,
        tenantId,
        "SELECT COUNT(*) AS total FROM monitored_domain WHERE tenant_id = ?",
      ).first();
      const totalCount = readCount(countRow);
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, domain, added_at, is_active, intentionally_non_sending
         FROM monitored_domain
         WHERE tenant_id = ?
         ORDER BY is_active DESC, added_at DESC
         LIMIT ? OFFSET ?`,
        [query.limit, query.offset],
      ).all();
      assertTenantRows(result.results, tenantId, "MCP domain query");
      return { items: result.results, totalCount };
    },

    listReports(tenantId, policyDomain, limit) {
      return reports.listReports(tenantId, { policyDomain, limit });
    },

    async listReportsPage(tenantId, query) {
      const countRow = await prepareTenantScoped(
        database,
        tenantId,
        "SELECT COUNT(*) AS total FROM report WHERE tenant_id = ? AND policy_domain = ?",
        [query.policyDomain],
      ).first();
      const totalCount = readCount(countRow);
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT id, tenant_id, report_type, policy_domain, period_start, period_end,
                received_at, record_count
         FROM report
         WHERE tenant_id = ? AND policy_domain = ?
         ORDER BY received_at DESC, id DESC
         LIMIT ? OFFSET ?`,
        [query.policyDomain, query.limit, query.offset],
      ).all();
      assertTenantRows(result.results, tenantId, "MCP report query");
      return {
        items: result.results.map((value) => {
          const row = record(value) ?? {};
          return {
            id: row.id,
            reportType: row.report_type,
            policyDomain: row.policy_domain,
            periodStart: row.period_start,
            periodEnd: row.period_end,
            receivedAt: row.received_at,
            recordCount: row.record_count,
          };
        }),
        totalCount,
      };
    },

    listSources(tenantId, limit) {
      return sourceSummaries(sourceDatabase, tenantId, { limit, offset: 0 });
    },

    listSourcesPage(tenantId, query) {
      return sourcePage(sourceDatabase, tenantId, query);
    },

    listAssessments(tenantId, policyDomain, limit) {
      return assessments.listAssessmentRuns(tenantId, { policyDomain, limit });
    },

    async listAssessmentsPage(tenantId, query) {
      const countRow = await prepareTenantScoped(
        database,
        tenantId,
        "SELECT COUNT(*) AS total FROM assessment_run WHERE tenant_id = ? AND domain = ?",
        [query.policyDomain],
      ).first();
      const totalCount = readCount(countRow);
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT id, tenant_id, domain, started_at, finished_at, score, grade, outcome, error_code
         FROM assessment_run
         WHERE tenant_id = ? AND domain = ?
         ORDER BY started_at DESC, id DESC
         LIMIT ? OFFSET ?`,
        [query.policyDomain, query.limit, query.offset],
      ).all();
      assertTenantRows(result.results, tenantId, "MCP assessment query");
      return {
        items: result.results.map((value) => {
          const row = record(value) ?? {};
          return {
            id: row.id,
            policyDomain: row.domain,
            startedAt: row.started_at,
            finishedAt: row.finished_at,
            score: row.score,
            grade: row.grade,
            outcome: row.outcome ?? "unknown",
            errorCode: row.error_code,
          };
        }),
        totalCount,
      };
    },

    getAssessment(tenantId, runId) {
      return assessments.findAssessmentRun(tenantId, runId);
    },

    listAlertHistory(tenantId, query) {
      return alerts.listHistory(tenantId, {
        limit: query.limit,
        ...(query.policyDomain === undefined ? {} : { policyDomain: query.policyDomain }),
        ...(query.severity === undefined
          ? {}
          : { severity: query.severity as "info" | "warn" | "critical" }),
      });
    },

    async listAlertHistoryPage(tenantId, query) {
      const predicates = ["tenant_id = ?"];
      const params: unknown[] = [];
      if (query.policyDomain !== undefined) {
        predicates.push("domain = ?");
        params.push(query.policyDomain);
      }
      if (query.severity !== undefined) {
        predicates.push("severity = ?");
        params.push(query.severity);
      }
      const countRow = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT COUNT(*) AS total FROM alert_event WHERE ${predicates.join(" AND ")}`,
        params,
      ).first();
      const totalCount = readCount(countRow);
      const rows = await alerts.listHistory(tenantId, {
        limit: query.limit,
        offset: query.offset,
        ...(query.policyDomain === undefined ? {} : { policyDomain: query.policyDomain }),
        ...(query.severity === undefined
          ? {}
          : { severity: query.severity as "info" | "warn" | "critical" }),
      });
      return {
        items: rows,
        totalCount,
      };
    },

    async getOverview(tenantId) {
      if (reportingDomain !== undefined) {
        const overviewRepo = createD1OverviewRepository({
          database,
          domains,
          snapshots,
          alerts,
          reportingDomain,
          now,
        });
        const input = await overviewRepo.load(tenantId);
        return projectOverview(input);
      }
      return loadOverviewWithoutReportingDomain(database, domains, alerts, tenantId, now());
    },

    async getDomainPosture(tenantId, policyDomain) {
      const domainRow = await domains.find(tenantId, policyDomain);
      if (domainRow === null) return null;

      const snapshot = await snapshots.latest(tenantId, policyDomain);
      const required =
        reportingDomain === undefined
          ? []
          : requiredRecordsFor(
              domainRow.domain,
              domainRow.ingest_mode as IngestMode,
              domainRow.report_token,
              reportingDomain,
            );
      const health =
        required.length === 0 ? null : domainHealthFromSnapshot(required, snapshot, now());
      const verification =
        required.length === 0 ? null : verificationFromSnapshot(required, snapshot);

      const rolloutItems = await rollout.load(tenantId);
      const domainRollout = rolloutItems.find((item) => item.policyDomain === policyDomain) ?? null;

      const hostedSpf = await loadHostedSpfReadOnly(database, tenantId, policyDomain);
      const mtaStsState = await mtaSts.inspectInitial(tenantId, policyDomain);
      const bimiRecord = await hostedBimi.find(tenantId, policyDomain);

      const verificationByKey = new Map(
        (verification?.records ?? []).map((rec) => [`${rec.kind}:${rec.name}`, rec.status]),
      );

      return {
        domain: domainRow.domain,
        active: domainRow.is_active === 1,
        ingestMode: domainRow.ingest_mode,
        addedAt: domainRow.added_at,
        intentionallyNonSending:
          domainRow.intentionally_non_sending === null
            ? null
            : domainRow.intentionally_non_sending === 1,
        reportToken: domainRow.report_token,
        health,
        verification:
          verification === null
            ? null
            : {
                status: verification.status,
                observedAt: verification.checkedAt,
                records: verification.records.map((rec) => ({
                  kind: rec.kind,
                  name: rec.name,
                  status: rec.status,
                  observedValue: rec.observed.join("; ") || null,
                  detail: rec.detail,
                })),
              },
        requiredRecords: required.map((rec) => ({
          kind: rec.kind,
          name: rec.name,
          type: rec.type,
          value: rec.value,
          status: verificationByKey.get(`${rec.kind}:${rec.name}`) ?? "not-checked",
        })),
        rollout:
          domainRollout === null
            ? null
            : {
                stage: domainRollout.currentStage.kind,
                label: domainRollout.currentStage.label,
                policy: domainRollout.currentStage.policy,
                effectivePolicy: domainRollout.currentStage.effectivePolicy,
                daysInStage: domainRollout.currentStage.daysInStage,
                isStalled: domainRollout.currentStage.isStalled,
                recommendation: domainRollout.recommendation,
                suitableForEnforcement: domainRollout.readiness.suitableForEnforcement,
              },
        hostedSpf,
        hostedMtaSts:
          mtaStsState.status === "present"
            ? {
                status: "present",
                discovery: mtaStsState.discovery,
                policyId: mtaStsState.version.document.policyId,
                mode: mtaStsState.version.document.mode,
                maxAge: mtaStsState.version.document.maxAge,
                mxPatterns: mtaStsState.version.document.mxPatterns,
                publishedAt: mtaStsState.version.publishedAt,
              }
            : {
                status: mtaStsState.status,
                discovery: null,
                policyId: null,
                mode: null,
                maxAge: null,
                mxPatterns: [],
                publishedAt: null,
              },
        hostedBimi:
          bimiRecord === null
            ? {
                configured: false,
                hasLogo: false,
                hasCertificate: false,
                logoSha256: null,
                certificateSha256: null,
              }
            : {
                configured: bimiRecord.logoKey !== null || bimiRecord.certificateKey !== null,
                hasLogo: bimiRecord.logoKey !== null,
                hasCertificate: bimiRecord.certificateKey !== null,
                logoSha256: bimiRecord.logoSha256,
                certificateSha256: bimiRecord.certificateSha256,
              },
      };
    },

    async getReportDetail(tenantId, reportId, query) {
      const metadata = await reports.findReport(tenantId, reportId);
      if (metadata === null) return null;

      const evidence = await reportsFeature.findReportEvidence(tenantId, reportId);
      const auth = evidence?.authenticity ?? null;
      const effectiveDisposition =
        auth === null
          ? null
          : auth.override?.decision === "include" || auth.override?.decision === "exclude"
            ? auth.override.decision
            : auth.excludedFromAnalyticsByDefault === true
              ? "exclude"
              : auth.excludedFromAnalyticsByDefault === false
                ? "include"
                : null;
      const authenticity =
        auth === null
          ? null
          : {
              state:
                auth.spfAligned === null && auth.dkimAligned === null && auth.assessedAt === null
                  ? "unknown"
                  : reportConfidenceState(auth.confidenceScore),
              label: effectiveDisposition ?? "unassessed",
              detail: auth.detail,
              spfAligned: auth.spfAligned,
              dkimAligned: auth.dkimAligned,
              confidenceScore: auth.confidenceScore,
              flagged: auth.flagged,
              effectiveDisposition,
              assessedAt: auth.assessedAt,
            };

      if (metadata.reportType === "dmarc-failure") {
        const failureReport = await reportsFeature.findFailureReport(tenantId, reportId);
        return {
          metadata,
          authenticity,
          rows: [],
          totalRows: 0,
          rowsAlreadyPaged: true,
          failureReport,
        };
      }

      if (metadata.reportType === "tlsrpt") {
        const policyCount = await prepareTenantScoped(
          database,
          tenantId,
          "SELECT COUNT(*) AS total FROM tlsrpt_policy WHERE tenant_id = ? AND report_id = ?",
          [reportId],
        ).first();
        const policyResult = await prepareTenantScoped(
          database,
          tenantId,
          `SELECT tenant_id, policy_type, policy_domain, mx_host, success_count, failure_count
           FROM tlsrpt_policy
           WHERE tenant_id = ? AND report_id = ?
           ORDER BY id ASC
           LIMIT ? OFFSET ?`,
          [reportId, query.limit, query.offset],
        ).all();
        assertTenantRows(policyResult.results, tenantId, "MCP TLS report detail query");
        return {
          metadata,
          authenticity,
          rows: [],
          totalRows: 0,
          rowsAlreadyPaged: true,
          totalTlsPolicies: readCount(policyCount),
          tlsPoliciesAlreadyPaged: true,
          tlsPolicies: policyResult.results.map((value) => {
            const row = record(value) ?? {};
            return {
              policyType: row.policy_type,
              policyDomain: row.policy_domain,
              mxHost: row.mx_host,
              successfulSessions: row.success_count,
              failedSessions: row.failure_count,
            };
          }),
        };
      }

      // Group the whole report by evaluated alignment. Only raw auth details are paged.
      const totals = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, COUNT(*) AS total, ${messageTotalSql("count")} AS messages,
                CASE
                  WHEN lower(dkim_evaluated) = 'pass' AND lower(spf_evaluated) = 'pass' THEN 'both'
                  WHEN lower(dkim_evaluated) = 'pass' THEN 'dkim-only'
                  WHEN lower(spf_evaluated) = 'pass' THEN 'spf-only'
                  WHEN lower(dkim_evaluated) = 'fail' AND lower(spf_evaluated) = 'fail' THEN 'neither'
                  ELSE 'unknown'
                END AS bucket
         FROM dmarc_row WHERE tenant_id = ? AND report_id = ?
         GROUP BY tenant_id, bucket`,
        [reportId],
      ).all();
      assertTenantRows(totals.results, tenantId, "MCP report alignment query");
      const counts = { both: 0, "dkim-only": 0, "spf-only": 0, neither: 0, unknown: 0 };
      let totalRows = 0;
      for (const value of totals.results) {
        const row = record(value);
        if (
          !row ||
          typeof row.bucket !== "string" ||
          !Object.hasOwn(counts, row.bucket) ||
          typeof row.messages !== "number"
        ) {
          throw new Error("Invalid report alignment totals");
        }
        counts[row.bucket as keyof typeof counts] = row.messages;
        totalRows += readCount(row);
      }
      const alignmentBreakdown = summariseAlignmentBuckets(counts);

      const dmarcRowsResult = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, id, source_ip, ${messageCountSql("count")} AS count, disposition, dkim_evaluated, spf_evaluated, header_from
         FROM dmarc_row
         WHERE tenant_id = ? AND report_id = ?
         ORDER BY count DESC, id ASC
         LIMIT ? OFFSET ?`,
        [reportId, query.limit, query.offset],
      ).all();
      assertTenantRows(dmarcRowsResult.results, tenantId, "MCP DMARC row query");

      const rowIds = dmarcRowsResult.results
        .map((value) => record(value)?.id)
        .filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id));

      const dkimByRow = new Map<number, Record<string, unknown>[]>();
      const spfByRow = new Map<number, Record<string, unknown>[]>();
      if (rowIds.length > 0) {
        const placeholders = rowIds.map(() => "?").join(", ");
        const dkimResult = await prepareTenantScoped(
          database,
          tenantId,
          `SELECT tenant_id, dmarc_row_id, domain, selector, result, human_result
           FROM dmarc_auth_dkim
           WHERE tenant_id = ? AND dmarc_row_id IN (${placeholders})
           ORDER BY dmarc_row_id, domain, selector`,
          rowIds,
        ).all();
        assertTenantRows(dkimResult.results, tenantId, "MCP DKIM auth query");
        for (const value of dkimResult.results) {
          const r = record(value);
          if (r === null || typeof r.dmarc_row_id !== "number") continue;
          const bucket = dkimByRow.get(r.dmarc_row_id) ?? [];
          bucket.push({
            domain: r.domain,
            selector: r.selector,
            result: r.result,
            humanResult: r.human_result,
          });
          dkimByRow.set(r.dmarc_row_id, bucket);
        }

        const spfResult = await prepareTenantScoped(
          database,
          tenantId,
          `SELECT tenant_id, dmarc_row_id, domain, scope, result
           FROM dmarc_auth_spf
           WHERE tenant_id = ? AND dmarc_row_id IN (${placeholders})
           ORDER BY dmarc_row_id, domain, scope`,
          rowIds,
        ).all();
        assertTenantRows(spfResult.results, tenantId, "MCP SPF auth query");
        for (const value of spfResult.results) {
          const r = record(value);
          if (r === null || typeof r.dmarc_row_id !== "number") continue;
          const bucket = spfByRow.get(r.dmarc_row_id) ?? [];
          bucket.push({
            domain: r.domain,
            scope: r.scope,
            result: r.result,
          });
          spfByRow.set(r.dmarc_row_id, bucket);
        }
      }

      return {
        metadata,
        authenticity,
        alignmentBreakdown,
        rows: dmarcRowsResult.results.map((value) => {
          const row = record(value) ?? {};
          const rowId = typeof row.id === "number" ? row.id : 0;
          return {
            rowId,
            sourceIp: row.source_ip,
            count: row.count,
            disposition: row.disposition,
            dkimEvaluated: row.dkim_evaluated,
            spfEvaluated: row.spf_evaluated,
            headerFrom: row.header_from,
            dkimAuth: dkimByRow.get(rowId) ?? [],
            spfAuth: spfByRow.get(rowId) ?? [],
          };
        }),
        totalRows,
        rowsAlreadyPaged: true,
      };
    },

    async getSourceDetail(tenantId, query) {
      if (query.entityKey !== undefined) {
        return sourceEntityDetail(sourceDatabase, tenantId, query.entityKey, query);
      }

      if (query.sourceIp === undefined) return null;
      const drilldown = await loadSourceDrilldown(sourceDatabase, tenantId, query.sourceIp);
      if (drilldown === null) return null;
      const decision = await loadSourceDecision(sourceDatabase, tenantId, query.sourceIp);
      // Match the drilldown's eligibility and order without its recent-history cap.
      const observationScope = `FROM dmarc_row AS row
        INNER JOIN report ON report.tenant_id = row.tenant_id AND report.id = row.report_id
        WHERE row.tenant_id = ? AND row.source_ip = ?
          AND (report.authenticity_effective_disposition IS NULL
            OR report.authenticity_effective_disposition = 'include')`;
      const observationCount = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT COUNT(*) AS total ${observationScope}`,
        [query.sourceIp],
      ).first();
      const observations = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT row.tenant_id, row.id AS rowId, row.report_id AS reportId,
                report.policy_domain AS policyDomain, report.period_start AS periodStart,
                report.period_end AS periodEnd, ${messageCountSql("row.count")} AS messageCount, row.disposition,
                row.dkim_evaluated AS dkimEvaluated, row.spf_evaluated AS spfEvaluated
         ${observationScope}
         ORDER BY report.period_end DESC, row.id DESC
         LIMIT ? OFFSET ?`,
        [query.sourceIp, query.limit, query.offset],
      ).all();
      assertTenantRows(observations.results, tenantId, "MCP source observations query");
      return {
        kind: "ip",
        source: drilldown.data.source,
        decision,
        forwarding: drilldown.forwarding,
        selectors: drilldown.data.selectors,
        observations: observations.results,
        totalObservations: readCount(observationCount),
        observationsAlreadyPaged: true,
      };
    },

    async getRolloutReadiness(tenantId, query) {
      const items = await rollout.load(tenantId);
      return query.policyDomain === undefined
        ? items
        : items.filter((item) => item.policyDomain === query.policyDomain);
    },

    async listIncidents(tenantId, query) {
      const items = await incidents.list(tenantId);
      return query.status === undefined
        ? items
        : items.filter((item) => item.status === query.status);
    },

    getIncident(tenantId, incidentId) {
      return incidents.get(tenantId, incidentId);
    },

    async getTlsHealth(tenantId, query) {
      const receivedSince = new Date(now().getTime() - query.days * DAY_MS).toISOString();
      const analytics = await tlsAnalytics.getDomainAnalytics(tenantId, {
        policyDomain: query.policyDomain,
        receivedSince,
      });
      const policyEffectiveness = await tlsEffectiveness.get(tenantId, query.policyDomain);
      return {
        policyDomain: analytics.policyDomain,
        receivedSince: analytics.receivedSince,
        totals: analytics.totals,
        reporterCount: analytics.reporters.length,
        failureTypes: analytics.failureTypes,
        failingMxHosts: analytics.failingMxHosts,
        policyEffectiveness,
      };
    },

    async getIngestDiagnostics(tenantId) {
      const currentNow = now();
      const dayWindow = diagnosticsDayWindowFor(currentNow, DIAGNOSTICS_WINDOW_DAYS);
      const window = {
        from: `${dayWindow.fromDay}T00:00:00.000Z`,
        to: `${dayWindow.toDay}T00:00:00.000Z`,
        previousFrom: `${dayWindow.previousFromDay}T00:00:00.000Z`,
      };
      const snapshot = await diagnostics.load(tenantId, window);
      const quietObs = await pipelineQuiet.load(tenantId);
      const isQuiet =
        quietObs !== null && Number.isFinite(Date.parse(quietObs.deadlineAt))
          ? currentNow.getTime() >= Date.parse(quietObs.deadlineAt)
          : false;
      return {
        window: {
          days: DIAGNOSTICS_WINDOW_DAYS,
          from: window.from,
          to: window.to,
        },
        ...snapshot,
        pipelineQuiet:
          quietObs === null
            ? { status: "not-configured", isQuiet: false, applicableDomainCount: 0 }
            : {
                status: isQuiet ? "quiet" : "active",
                isQuiet,
                applicableDomainCount: quietObs.applicableDomainCount,
                quietSinceAt: quietObs.quietSinceAt,
                lastSmtpReceivedAt: quietObs.lastSmtpReceivedAt,
                deadlineAt: quietObs.deadlineAt,
              },
      };
    },

    async listPendingChanges(tenantId, query) {
      const items = await pendingChanges.list(tenantId, query.policyDomain ?? null);
      return query.state === undefined ? items : items.filter((item) => item.state === query.state);
    },

    searchPosture(tenantId, query) {
      return search.search(tenantId, query);
    },
  };
}

async function loadHostedSpfReadOnly(
  database: TenantDatabase,
  tenantId: string,
  policyDomain: string,
): Promise<Record<string, unknown> | null> {
  const row = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT
       t.tenant_id, t.target_id, t.status, t.failure_code, t.last_verified_at,
       r.graph_lookup_count_before, r.graph_lookup_count_after, r.graph_void_lookup_count
     FROM hosted_spf_target AS t
     LEFT JOIN hosted_spf_revision AS r
       ON r.tenant_id = t.tenant_id
      AND r.revision_id = COALESCE(t.active_revision_id, t.desired_revision_id)
     WHERE t.tenant_id = ? AND t.policy_domain = ?`,
    [policyDomain],
  ).first();
  if (row === null) return null;
  const obj = record(row);
  if (obj === null || obj.tenant_id !== tenantId) {
    throw new Error("MCP hosted SPF read crossed the tenant boundary.");
  }
  return {
    configured: true,
    status: obj.status,
    targetName: obj.target_id,
    lastVerifiedAt: obj.last_verified_at,
    failureCode: obj.failure_code,
    lookupCountBefore: obj.graph_lookup_count_before ?? null,
    lookupCountAfter: obj.graph_lookup_count_after ?? null,
    voidLookupCount: obj.graph_void_lookup_count ?? null,
  };
}

async function loadOverviewWithoutReportingDomain(
  database: TenantDatabase,
  domains: ReturnType<typeof createD1MonitoredDomainStore>,
  alerts: ReturnType<typeof createAlertRepository>,
  tenantId: string,
  now: Date,
): Promise<unknown> {
  const domainRows = await domains.list(tenantId);
  const until = Math.floor(now.getTime() / 1_000);
  const since = until - OVERVIEW_RANGE_DAYS * DAY_SECONDS;
  const rollupResult = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT
       row.tenant_id,
       1 AS sample_interval,
       ${messageTotalSql("row.count")} AS message_count,
       row.source_ip,
       row.dkim_evaluated,
       row.spf_evaluated,
       CASE
         WHEN (
           SELECT override.decision
           FROM report_authenticity_override AS override
           WHERE override.tenant_id = rep.tenant_id
             AND rep.id = override.report_id
           ORDER BY override.commit_order DESC
           LIMIT 1
         ) = 'include' THEN 'operator-included'
         WHEN rep.authenticity_effective_disposition = 'include' THEN 'authentically-included'
         ELSE 'unassessed'
       END AS inclusion_origin
     FROM dmarc_row AS row
     INNER JOIN report AS rep
       ON rep.tenant_id = row.tenant_id AND rep.id = row.report_id
     INNER JOIN monitored_domain AS md
       ON md.tenant_id = rep.tenant_id
      AND md.domain = rep.policy_domain
      AND md.is_active = 1
     WHERE row.tenant_id = ?
       AND rep.tenant_id = ?
       AND rep.period_end >= ?
       AND rep.period_start < ?
       AND (rep.authenticity_effective_disposition IS NULL
         OR rep.authenticity_effective_disposition = 'include')
     GROUP BY row.tenant_id, row.source_ip, row.dkim_evaluated, row.spf_evaluated, inclusion_origin
     LIMIT 5000`,
    [tenantId, since, until],
  ).all();
  assertTenantRows(rollupResult.results, tenantId, "MCP overview rollup query");

  const rules = await alerts.listRules(tenantId);
  const undeliverableAlertRules = rules.filter(
    (rule) => rule.enabled && rule.config.channelIds.length === 0,
  ).length;
  const history = await alerts.listHistory(tenantId, { limit: 10 });

  return projectOverview({
    undeliverableAlertRules,
    domains: domainRows.map((row) => ({
      domain: row.domain,
      isActive: row.is_active === 1,
      health: null,
      recordsToReview: [],
    })),
    rollups: rollupResult.results.map((value) => {
      const row = record(value) ?? {};
      return {
        _sample_interval: 1,
        messageCount: typeof row.message_count === "number" ? row.message_count : 0,
        sourceIp: String(row.source_ip ?? ""),
        dkimEvaluated: String(row.dkim_evaluated ?? "unknown"),
        spfEvaluated: String(row.spf_evaluated ?? "unknown"),
        inclusionOrigin:
          row.inclusion_origin === "authentically-included" ||
          row.inclusion_origin === "operator-included"
            ? row.inclusion_origin
            : "unassessed",
      };
    }),
    alerts: history.map((event) => ({
      eventId: event.eventId,
      eventType: event.eventType,
      policyDomain: event.policyDomain,
      severity: event.severity,
      detail: event.detail,
      createdAt: event.createdAt,
    })),
    assessments: [],
    alignmentTrend: [],
  });
}

function assertTenantRows(rows: readonly unknown[], tenantId: string, label: string): void {
  if (rows.some((row) => record(row)?.tenant_id !== tenantId)) {
    throw new Error(`${label} crossed the tenant boundary.`);
  }
}

function readCount(value: unknown): number {
  const row = record(value);
  const total = row?.total;
  if (typeof total === "number" && Number.isSafeInteger(total) && total >= 0) return total;
  if (typeof total === "string" && /^\d+$/u.test(total)) return Number(total);
  return 0;
}
