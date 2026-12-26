import { normalizeMonitoredDomain, requiredRecordsFor } from "../../domains/records";
import { verificationFromSnapshot } from "../../domains/verification";
import type { IngestMode } from "../../ingest/addressing";
import { authenticateAccessRequest } from "../../security/access";
import type { ReportType } from "../../shared/types";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

export const SETUP_JOURNEY_PATH = "/api/v1/setup-journey";

export type SetupJourneyStepState = "complete" | "action-needed" | "waiting" | "unavailable";

export interface SetupJourneyAction {
  readonly label: string;
  readonly href: string;
}

export interface SetupJourneyStep {
  readonly id:
    | "monitoring"
    | "report-routing"
    | "first-report"
    | "source-classification"
    | "enforcement-readiness";
  readonly title: string;
  readonly state: SetupJourneyStepState;
  readonly detail: string;
  readonly action: SetupJourneyAction | null;
}

interface SourceClassificationStats {
  readonly observed_source_count: number;
  readonly mapped_source_count: number;
  readonly entity_count: number;
  readonly classified_entity_count: number;
}

const allowedQueryKeys = new Set(["policyDomain"]);

export const routes = [
  { method: "GET", path: "/api/v1/setup-journey", access: "authenticated", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== SETUP_JOURNEY_PATH) return null;

  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET" });
  }
  if (
    hasRequestBody(request) ||
    [...url.searchParams.keys()].some((key) => !allowedQueryKeys.has(key))
  ) {
    return apiInvalidRequest();
  }
  const policyDomains = url.searchParams.getAll("policyDomain");
  const policyDomain =
    policyDomains.length === 1 ? normalizeMonitoredDomain(policyDomains[0] ?? "") : null;
  if (policyDomain === null) return apiInvalidRequest();

  const tenantId = context.tenantId.trim();
  const reportingDomain = context.reportingDomain?.trim().toLowerCase();
  const domains = context.domains;
  const snapshots = context.snapshots;
  const sourceDatabase = context.sourceSurfaces;
  const rollout = context.rollout;
  if (
    tenantId === "" ||
    reportingDomain === undefined ||
    reportingDomain === "" ||
    domains === undefined ||
    snapshots === undefined ||
    sourceDatabase === undefined ||
    rollout === undefined
  ) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }

  try {
    // Keep binding reads sequential. This path stays below the Workers six-connection ceiling and
    // preserves the evidence order the journey presents to the operator.
    const domain = await domains.find(tenantId, policyDomain);
    if (domain === null || domain.tenant_id !== tenantId) {
      return apiError(404, "resource-not-found", "Monitored domain not found");
    }
    const ingestMode = normalizedIngestMode(domain.ingest_mode);
    const requiredRecords = requiredRecordsFor(
      policyDomain,
      ingestMode,
      domain.report_token,
      reportingDomain,
    );
    const snapshot = await snapshots.latest(tenantId, policyDomain);
    const verification = verificationFromSnapshot(requiredRecords, snapshot);
    const reports = await context.reports.listReports(tenantId, {
      policyDomain,
      limit: 1,
      reportType: "dmarc-aggregate",
      liveInboundOnly: true,
    });
    const sourceStats = await sourceDatabase.first<SourceClassificationStats>({
      sql: sourceClassificationSql,
      params: [tenantId, policyDomain],
    });
    const rolloutAssessments = await rollout.load(tenantId);
    const rolloutAssessment = rolloutAssessments.find(
      (assessment) => assessment.policyDomain === policyDomain,
    );

    const candidateReport = reports[0] ?? null;
    const firstReport =
      candidateReport !== null && candidateReport.reportType === "dmarc-aggregate"
        ? candidateReport
        : null;
    const reportEvidence = await domains.reportEvidence?.(tenantId, policyDomain);
    const mx =
      snapshot?.tenantId === tenantId && snapshot.domain === policyDomain
        ? snapshot.records.filter(
            (record) => record.recordKind === "mx" && record.lookupName === policyDomain,
          )
        : [];
    const mtaStsApplicability =
      mx.length === 0 || mx.some((record) => record.state === "unresolved")
        ? "unavailable"
        : mx.every((record) => record.state === "absent")
          ? "no-mx"
          : !mx.every((record) => record.state === "present")
            ? "unavailable"
            : mx.every((record) => /^0\s+\.$/u.test(record.value?.trim() ?? ""))
              ? "null-mx"
              : mx.some((record) => /^0\s+\.$/u.test(record.value?.trim() ?? ""))
                ? "unavailable"
                : "applicable";
    return apiSuccess({
      policyDomain,
      ingestMode,
      observedMessageCount: reportEvidence?.observedMessageCount ?? null,
      mtaStsApplicability,
      steps: Object.freeze([
        monitoringStep(policyDomain, domain.is_active === 1),
        reportRoutingStep(
          policyDomain,
          ingestMode,
          requiredRecords.length,
          verification,
          firstReport !== null,
        ),
        firstReportStep(policyDomain, ingestMode, firstReport, verification),
        sourceClassificationStep(sourceStats),
        enforcementReadinessStep(rolloutAssessment),
      ] satisfies readonly SetupJourneyStep[]),
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

const sourceClassificationSql = `
  SELECT
    COUNT(DISTINCT row.source_ip) AS observed_source_count,
    COUNT(DISTINCT address.source_ip) AS mapped_source_count,
    COUNT(DISTINCT entity.entity_key) AS entity_count,
    COUNT(DISTINCT CASE
      WHEN decision.decision IN ('authorized', 'unauthorized', 'forwarder', 'suspicious')
      THEN entity.entity_key END) AS classified_entity_count
  FROM dmarc_row AS row
  INNER JOIN report
    ON report.tenant_id = row.tenant_id
   AND report.id = row.report_id
  LEFT JOIN source_entity_address AS address
    ON address.tenant_id = row.tenant_id
   AND address.source_ip = row.source_ip
  LEFT JOIN source_entity AS entity
    ON entity.tenant_id = address.tenant_id
   AND entity.entity_key = address.entity_key
  LEFT JOIN source_entity_decision AS decision
    ON decision.tenant_id = entity.tenant_id
   AND decision.entity_key = entity.entity_key
  WHERE row.tenant_id = ?
    AND report.policy_domain = ?
`;

function monitoringStep(policyDomain: string, active: boolean): SetupJourneyStep {
  return step({
    id: "monitoring",
    title: "Monitor the domain",
    state: active ? "complete" : "action-needed",
    detail: active
      ? "Monitoring and report attribution are active for this domain."
      : "The domain is retained, but report attribution is inactive until an operator reactivates it.",
    action: active ? null : { label: "Reactivate domain", href: domainRecordsHref(policyDomain) },
  });
}

function reportRoutingStep(
  policyDomain: string,
  ingestMode: IngestMode,
  requiredRecordCount: number,
  verification: ReturnType<typeof verificationFromSnapshot>,
  hasReportReceipt: boolean,
): SetupJourneyStep {
  const recordsHref = domainRecordsHref(policyDomain);
  const publishedCount =
    verification?.records.filter((record) => record.status === "published").length ?? 0;
  if (verification === null) {
    return step({
      id: "report-routing",
      title: "Publish and verify report routing",
      state: "waiting",
      detail:
        ingestMode === "central"
          ? "No stored DNS verification proves the central reporting records yet."
          : "No stored DNS verification proves the direct report record yet, and direct inbound mail remains unproven.",
      action: { label: "Verify report records", href: recordsHref },
    });
  }
  if (verification.status === "incomplete") {
    return step({
      id: "report-routing",
      title: "Publish and verify report routing",
      state: "action-needed",
      detail: `${String(publishedCount)} of ${String(requiredRecordCount)} required ${modeRoutingLabel(ingestMode)} records are verified.`,
      action: { label: "Review and verify records", href: recordsHref },
    });
  }
  if (verification.status === "unverifiable") {
    return step({
      id: "report-routing",
      title: "Publish and verify report routing",
      state: "unavailable",
      detail: `The latest DNS check could not verify every ${modeRoutingLabel(ingestMode)} record.`,
      action: { label: "Retry record verification", href: recordsHref },
    });
  }
  if (ingestMode === "per-zone" && !hasReportReceipt) {
    return step({
      id: "report-routing",
      title: "Publish and verify report routing",
      state: "waiting",
      detail:
        "The DMARC report record is verified, but direct inbound mail remains unproven until a live DMARC aggregate report arrives.",
      action: { label: "Review direct inbound routing", href: recordsHref },
    });
  }
  return step({
    id: "report-routing",
    title: "Publish and verify report routing",
    state: "complete",
    detail:
      ingestMode === "central"
        ? `All ${String(requiredRecordCount)} required records for the central reporting address are verified.`
        : "The DMARC report record is verified and a live DMARC aggregate report proves the direct inbound mail path.",
    action: null,
  });
}

function firstReportStep(
  policyDomain: string,
  ingestMode: IngestMode,
  firstReport: Awaited<ReturnType<ApiHandlerDependencies["reports"]["listReports"]>>[number] | null,
  verification: ReturnType<typeof verificationFromSnapshot>,
): SetupJourneyStep {
  if (firstReport !== null) {
    return step({
      id: "first-report",
      title: "Receive the first report",
      state: "complete",
      detail: `A ${reportTypeLabel(firstReport.reportType)} was observed at ${firstReport.receivedAt}.`,
      action: null,
    });
  }
  if (verification?.status === "incomplete") {
    return step({
      id: "first-report",
      title: "Receive the first report",
      state: "action-needed",
      detail:
        ingestMode === "central"
          ? "Required central reporting DNS records are incomplete, so live DMARC aggregate reports cannot arrive until DNS setup is verified."
          : "Required direct reporting DNS records are incomplete, so live DMARC aggregate reports cannot arrive until DNS setup is verified.",
      action: {
        label: "Review and verify records",
        href: domainRecordsHref(policyDomain),
      },
    });
  }
  return step({
    id: "first-report",
    title: "Receive the first report",
    state: "waiting",
    detail:
      ingestMode === "central"
        ? "No live DMARC aggregate report has reached the central reporting address yet."
        : "No live DMARC aggregate report has proved the operator-managed direct inbound mail path yet.",
    action: {
      label:
        ingestMode === "central"
          ? "Review central reporting address"
          : "Review direct inbound routing",
      href: domainRecordsHref(policyDomain),
    },
  });
}

function sourceClassificationStep(candidate: SourceClassificationStats | null): SetupJourneyStep {
  const stats = normalizedSourceStats(candidate);
  const action = { label: "Review sending sources", href: "/sources" };
  if (stats === null) {
    return step({
      id: "source-classification",
      title: "Decide on sending sources",
      state: "unavailable",
      detail: "Stored source decision counts could not be read safely.",
      action,
    });
  }
  if (stats.observed_source_count === 0) {
    return step({
      id: "source-classification",
      title: "Decide on sending sources",
      state: "waiting",
      detail: "No aggregate-report row has identified a sending source for this domain yet.",
      action,
    });
  }
  if (stats.mapped_source_count < stats.observed_source_count) {
    return step({
      id: "source-classification",
      title: "Decide on sending sources",
      state: "waiting",
      detail: `${String(stats.mapped_source_count)} of ${String(stats.observed_source_count)} observed source addresses have been matched to a sender.`,
      action,
    });
  }
  if (stats.entity_count > 0 && stats.classified_entity_count === stats.entity_count) {
    return step({
      id: "source-classification",
      title: "Decide on sending sources",
      state: "complete",
      detail: `All ${String(stats.entity_count)} observed sending sources have a decision.`,
      action: null,
    });
  }
  return step({
    id: "source-classification",
    title: "Decide on sending sources",
    state: "action-needed",
    detail: `${String(stats.classified_entity_count)} of ${String(stats.entity_count)} observed sending sources have a decision.`,
    action,
  });
}

function enforcementReadinessStep(
  assessment:
    | Awaited<ReturnType<NonNullable<ApiHandlerDependencies["rollout"]>["load"]>>[number]
    | undefined,
): SetupJourneyStep {
  const action = { label: "Resolve rollout blockers", href: "/rollout" };
  if (assessment === undefined) {
    return step({
      id: "enforcement-readiness",
      title: "Reach enforcement readiness",
      state: "waiting",
      detail: "No stored rollout projection is available for this domain yet.",
      action,
    });
  }
  if (assessment.readiness.suitableForEnforcement) {
    return step({
      id: "enforcement-readiness",
      title: "Reach enforcement readiness",
      state: "complete",
      detail: `${assessment.currentStage.label} is supported by the stored rollout evidence with no active blocker.`,
      action: null,
    });
  }
  const blockerCount = assessment.readiness.blockers.length;
  return step({
    id: "enforcement-readiness",
    title: "Reach enforcement readiness",
    state: assessment.recommendation === "unavailable" ? "unavailable" : "action-needed",
    detail:
      blockerCount > 0
        ? `${String(blockerCount)} stored rollout blocker${blockerCount === 1 ? " remains" : "s remain"}. ${assessment.recommendationDetail}`
        : assessment.recommendationDetail,
    action,
  });
}

function normalizedSourceStats(
  candidate: SourceClassificationStats | null,
): SourceClassificationStats | null {
  if (candidate === null) return null;
  const values = [
    candidate.observed_source_count,
    candidate.mapped_source_count,
    candidate.entity_count,
    candidate.classified_entity_count,
  ];
  return values.every((value) => Number.isSafeInteger(value) && value >= 0) &&
    candidate.mapped_source_count <= candidate.observed_source_count &&
    candidate.classified_entity_count <= candidate.entity_count
    ? candidate
    : null;
}

function normalizedIngestMode(value: string): IngestMode {
  if (value === "central" || value === "per-zone") return value;
  throw new Error("Monitored domain has an invalid ingest mode");
}

function modeRoutingLabel(mode: IngestMode): string {
  return mode === "central" ? "central reporting" : "direct reporting";
}

function reportTypeLabel(reportType: ReportType): string {
  switch (reportType) {
    case "dmarc-aggregate":
      return "DMARC aggregate report";
    case "dmarc-failure":
      return "DMARC failure report";
    case "tlsrpt":
      return "SMTP TLS report";
    case "unknown":
      return "unclassified report";
  }
}

function domainRecordsHref(policyDomain: string): string {
  return `/domains/${encodeURIComponent(policyDomain)}`;
}

function step(value: SetupJourneyStep): SetupJourneyStep {
  if (value.state === "complete" && value.action !== null) {
    throw new Error("A completed setup step cannot carry a completion action");
  }
  if (value.state !== "complete" && value.action === null) {
    throw new Error("An incomplete setup step must carry a completion action");
  }
  return Object.freeze(value);
}
