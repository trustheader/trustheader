import {
  boundedDiagnosticString,
  DEFAULT_TOOL_LIMIT,
  decodeOffsetCursor,
  MAX_TOOL_ITEMS,
  paginateItems,
  pick,
  record,
  redactEmailLocalPart,
  safeNullableNumber,
  safeNullableString,
  safeNumber,
  safeString,
  validateAllowedKeys,
  validateLimit,
  validateOptionalDomain,
  validateOptionalEnum,
  validateOptionalString,
  validatePositiveInteger,
  validateRequiredDomain,
  validateRequiredString,
} from "./protocol";

const ALERT_SEVERITIES = ["info", "warn", "critical"] as const;
const INCIDENT_STATUSES = ["open", "investigating", "mitigated", "resolved"] as const;
const PENDING_CHANGE_STATES = [
  "pending",
  "approved",
  "applying",
  "verified",
  "declined",
  "expired",
  "failed",
] as const;

const IP_PATTERN = /^[0-9a-fA-F:.]{2,64}$/u;

export interface McpPageResult<T = unknown> {
  readonly items: readonly T[];
  readonly totalCount: number;
  readonly hasMore?: boolean;
}

export interface McpDataSource {
  listDomains(tenantId: string, limit: number): Promise<readonly unknown[]>;
  listReports(tenantId: string, policyDomain: string, limit: number): Promise<readonly unknown[]>;
  listSources(tenantId: string, limit: number): Promise<readonly unknown[]>;
  listAssessments(
    tenantId: string,
    policyDomain: string,
    limit: number,
  ): Promise<readonly unknown[]>;
  getAssessment(tenantId: string, runId: number): Promise<unknown | null>;
  listAlertHistory(
    tenantId: string,
    query: { readonly policyDomain?: string; readonly severity?: string; readonly limit: number },
  ): Promise<readonly unknown[]>;

  listDomainsPage?(
    tenantId: string,
    query: { readonly limit: number; readonly offset: number },
  ): Promise<McpPageResult>;
  listReportsPage?(
    tenantId: string,
    query: { readonly policyDomain: string; readonly limit: number; readonly offset: number },
  ): Promise<McpPageResult>;
  listSourcesPage?(
    tenantId: string,
    query: { readonly limit: number; readonly offset: number },
  ): Promise<McpPageResult>;
  listAssessmentsPage?(
    tenantId: string,
    query: { readonly policyDomain: string; readonly limit: number; readonly offset: number },
  ): Promise<McpPageResult>;
  listAlertHistoryPage?(
    tenantId: string,
    query: {
      readonly policyDomain?: string;
      readonly severity?: string;
      readonly limit: number;
      readonly offset: number;
    },
  ): Promise<McpPageResult>;

  getOverview?(tenantId: string): Promise<unknown>;
  getDomainPosture?(tenantId: string, policyDomain: string): Promise<unknown | null>;
  getReportDetail?(
    tenantId: string,
    reportId: number,
    query: { readonly limit: number; readonly offset: number },
  ): Promise<unknown | null>;
  getSourceDetail?(
    tenantId: string,
    query: {
      readonly sourceIp?: string;
      readonly entityKey?: string;
      readonly limit: number;
      readonly offset: number;
    },
  ): Promise<unknown | null>;
  getRolloutReadiness?(
    tenantId: string,
    query: { readonly policyDomain?: string },
  ): Promise<readonly unknown[]>;
  listIncidents?(
    tenantId: string,
    query: { readonly status?: string },
  ): Promise<{ readonly items: readonly unknown[]; readonly windowTruncated: boolean }>;
  getIncident?(tenantId: string, incidentId: string): Promise<unknown | null>;
  getTlsHealth?(
    tenantId: string,
    query: { readonly policyDomain: string; readonly days: number },
  ): Promise<unknown>;
  getIngestDiagnostics?(tenantId: string): Promise<unknown>;
  listPendingChanges?(
    tenantId: string,
    query: { readonly policyDomain?: string; readonly state?: string },
  ): Promise<readonly unknown[]>;
  searchPosture?(tenantId: string, query: string): Promise<unknown>;
}

export interface ToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export type ToolExecutionResult =
  { readonly value: Record<string, unknown> } | { readonly error: string } | null;

export const MCP_TOOLS = Object.freeze([
  tool("list_domains", "List monitored domains without ingest tokens or generated addresses.", {
    limit: limitProperty(),
    cursor: cursorProperty(),
  }),
  tool(
    "list_reports",
    "List report summaries for one monitored domain without reporter identities or archive keys.",
    {
      policyDomain: domainProperty(),
      limit: limitProperty(),
      cursor: cursorProperty(),
    },
    ["policyDomain"],
  ),
  tool(
    "list_sources",
    "List aggregate sending-source entities without IP addresses, PTRs, ASNs, or operator notes.",
    {
      limit: limitProperty(),
      cursor: cursorProperty(),
    },
  ),
  tool(
    "list_assessments",
    "List assessment run summaries for one monitored domain.",
    {
      policyDomain: domainProperty(),
      limit: limitProperty(),
      cursor: cursorProperty(),
    },
    ["policyDomain"],
  ),
  tool(
    "get_assessment_findings",
    "Read bounded diagnostic findings from one assessment run.",
    {
      runId: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      limit: limitProperty(MAX_TOOL_ITEMS),
      cursor: cursorProperty(),
    },
    ["runId"],
  ),
  tool(
    "list_alert_history",
    "List alert history with bounded detail without delivery channel targets, delivery attempt details, or actor identities.",
    {
      policyDomain: domainProperty(),
      severity: { type: "string", enum: [...ALERT_SEVERITIES] },
      limit: limitProperty(),
      cursor: cursorProperty(),
    },
  ),
  tool(
    "get_overview",
    "Read tenant posture KPIs, 30-day alignment summary, attention items, and undeliverable alert rule counts.",
    {},
  ),
  tool(
    "get_domain_posture",
    "Read domain verification state, required DNS records, DMARC rollout stage, and hosted SPF, MTA-STS, and BIMI state.",
    {
      policyDomain: domainProperty(),
    },
    ["policyDomain"],
  ),
  tool(
    "get_report_detail",
    "Read report metadata, alignment and authenticity evidence. Use limit and cursor to page DMARC rows or TLS policies via rows.nextCursor or tlsPolicies.nextCursor.",
    {
      reportId: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      limit: limitProperty(),
      cursor: cursorProperty(),
    },
    ["reportId"],
  ),
  tool(
    "get_source_detail",
    "Read sending-source entity or IP history, PTR, ASN, and provider attribution, recent observations, and current operator decision.",
    {
      sourceIp: { type: "string", minLength: 2, maxLength: 64 },
      entityKey: { type: "string", minLength: 1, maxLength: 128 },
      limit: limitProperty(),
      cursor: cursorProperty(),
    },
  ),
  tool(
    "get_rollout_readiness",
    "Read DMARC enforcement rollout readiness, policy impacts, and blocking senders for monitored domains.",
    {
      policyDomain: domainProperty(),
      limit: limitProperty(),
      cursor: cursorProperty(),
    },
  ),
  tool(
    "list_incidents",
    "List spoof incidents with status, message volume, attribution, and observation counts. If windowTruncated is true, older incidents were not searched and totalCount is unknown. Use nextCursor to page within the window.",
    {
      status: { type: "string", enum: [...INCIDENT_STATUSES] },
      limit: limitProperty(),
      cursor: cursorProperty(),
    },
  ),
  tool(
    "get_incident",
    "Read one spoof incident with its evidence summary and timeline.",
    {
      incidentId: { type: "string", minLength: 1, maxLength: 128 },
      limit: limitProperty(),
      cursor: cursorProperty(),
    },
    ["incidentId"],
  ),
  tool(
    "get_tls_health",
    "Read TLS-RPT failure breakdown, MX certificate health summary, and MTA-STS policy effectiveness for one domain.",
    {
      policyDomain: domainProperty(),
      days: { type: "integer", minimum: 1, maximum: 90, default: 30 },
    },
    ["policyDomain"],
  ),
  tool(
    "get_ingest_diagnostics",
    "Read 30-day ingest health diagnostics, active triage counts, and pipeline-quiet status.",
    {},
  ),
  tool("list_pending_changes", "List approval-gated pending DNS changes in read-only mode.", {
    policyDomain: domainProperty(),
    state: { type: "string", enum: [...PENDING_CHANGE_STATES] },
    limit: limitProperty(),
    cursor: cursorProperty(),
  }),
  tool(
    "search_posture",
    "Search across monitored domains, sources, DKIM selectors, reporters, and reports.",
    {
      query: { type: "string", minLength: 1, maxLength: 128 },
    },
    ["query"],
  ),
]);

export const KNOWN_TOOL_NAMES = new Set(MCP_TOOLS.map((item) => item.name));

export function parseToolCall(value: unknown): ToolCall | null {
  const params = record(value);
  if (params === null || typeof params.name !== "string") return null;
  if (validateAllowedKeys(params, ["name", "arguments"]) !== null) return null;
  const args = params.arguments === undefined ? {} : record(params.arguments);
  if (args === null) return null;
  return { name: params.name, arguments: args };
}

export async function executeMcpTool(
  call: ToolCall,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const args = call.arguments;
  switch (call.name) {
    case "list_domains":
      return runListDomains(args, tenantId, data);
    case "list_reports":
      return runListReports(args, tenantId, data);
    case "list_sources":
      return runListSources(args, tenantId, data);
    case "list_assessments":
      return runListAssessments(args, tenantId, data);
    case "get_assessment_findings":
      return runGetAssessmentFindings(args, tenantId, data);
    case "list_alert_history":
      return runListAlertHistory(args, tenantId, data);
    case "get_overview":
      return runGetOverview(args, tenantId, data);
    case "get_domain_posture":
      return runGetDomainPosture(args, tenantId, data);
    case "get_report_detail":
      return runGetReportDetail(args, tenantId, data);
    case "get_source_detail":
      return runGetSourceDetail(args, tenantId, data);
    case "get_rollout_readiness":
      return runGetRolloutReadiness(args, tenantId, data);
    case "list_incidents":
      return runListIncidents(args, tenantId, data);
    case "get_incident":
      return runGetIncident(args, tenantId, data);
    case "get_tls_health":
      return runGetTlsHealth(args, tenantId, data);
    case "get_ingest_diagnostics":
      return runGetIngestDiagnostics(args, tenantId, data);
    case "list_pending_changes":
      return runListPendingChanges(args, tenantId, data);
    case "search_posture":
      return runSearchPosture(args, tenantId, data);
    default:
      return null;
  }
}

async function runListDomains(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["limit", "cursor"]);
  if (keysError !== null) return { error: keysError };
  const limit = validateLimit(args.limit);
  if (!limit.ok) return { error: limit.error };
  const offset = decodeOffsetCursor(args.cursor);
  if (!offset.ok) return { error: offset.error };

  const listDomainsPage = data.listDomainsPage;
  const page =
    listDomainsPage !== undefined
      ? await loadNativePage(
          () => listDomainsPage(tenantId, { limit: limit.value, offset: offset.value }),
          limit.value,
          offset.value,
          domainSummary,
        )
      : paginateItems(
          (
            await data.listDomains(
              tenantId,
              offset.value === 0 ? limit.value : offset.value + limit.value,
            )
          ).map(domainSummary),
          { offset: offset.value, limit: limit.value },
        );

  return {
    value: {
      domains: page.items,
      items: page.items,
      totalCount: page.totalCount,
      truncated: page.truncated,
      nextCursor: page.nextCursor,
    },
  };
}

async function runListReports(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["policyDomain", "limit", "cursor"]);
  if (keysError !== null) return { error: keysError };
  const policyDomain = validateRequiredDomain(args.policyDomain, "policyDomain");
  if (!policyDomain.ok) return { error: policyDomain.error };
  const limit = validateLimit(args.limit);
  if (!limit.ok) return { error: limit.error };
  const offset = decodeOffsetCursor(args.cursor);
  if (!offset.ok) return { error: offset.error };

  const listReportsPage = data.listReportsPage;
  const page =
    listReportsPage !== undefined
      ? await loadNativePage(
          () =>
            listReportsPage(tenantId, {
              policyDomain: policyDomain.value,
              limit: limit.value,
              offset: offset.value,
            }),
          limit.value,
          offset.value,
          reportSummary,
        )
      : paginateItems(
          (
            await data.listReports(
              tenantId,
              policyDomain.value,
              offset.value === 0 ? limit.value : offset.value + limit.value,
            )
          ).map(reportSummary),
          { offset: offset.value, limit: limit.value },
        );

  return {
    value: {
      reports: page.items,
      items: page.items,
      totalCount: page.totalCount,
      truncated: page.truncated,
      nextCursor: page.nextCursor,
    },
  };
}

async function runListSources(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["limit", "cursor"]);
  if (keysError !== null) return { error: keysError };
  const limit = validateLimit(args.limit);
  if (!limit.ok) return { error: limit.error };
  const offset = decodeOffsetCursor(args.cursor);
  if (!offset.ok) return { error: offset.error };

  const listSourcesPage = data.listSourcesPage;
  const page =
    listSourcesPage !== undefined
      ? await loadNativePage(
          () => listSourcesPage(tenantId, { limit: limit.value, offset: offset.value }),
          limit.value,
          offset.value,
          sourceSummary,
        )
      : paginateItems(
          (
            await data.listSources(
              tenantId,
              offset.value === 0 ? limit.value : offset.value + limit.value,
            )
          ).map(sourceSummary),
          { offset: offset.value, limit: limit.value },
        );

  return {
    value: {
      sources: page.items,
      items: page.items,
      totalCount: page.totalCount,
      truncated: page.truncated,
      nextCursor: page.nextCursor,
    },
  };
}

async function runListAssessments(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["policyDomain", "limit", "cursor"]);
  if (keysError !== null) return { error: keysError };
  const policyDomain = validateRequiredDomain(args.policyDomain, "policyDomain");
  if (!policyDomain.ok) return { error: policyDomain.error };
  const limit = validateLimit(args.limit);
  if (!limit.ok) return { error: limit.error };
  const offset = decodeOffsetCursor(args.cursor);
  if (!offset.ok) return { error: offset.error };

  const listAssessmentsPage = data.listAssessmentsPage;
  const page =
    listAssessmentsPage !== undefined
      ? await loadNativePage(
          () =>
            listAssessmentsPage(tenantId, {
              policyDomain: policyDomain.value,
              limit: limit.value,
              offset: offset.value,
            }),
          limit.value,
          offset.value,
          assessmentSummary,
        )
      : paginateItems(
          (
            await data.listAssessments(
              tenantId,
              policyDomain.value,
              offset.value === 0 ? limit.value : offset.value + limit.value,
            )
          ).map(assessmentSummary),
          { offset: offset.value, limit: limit.value },
        );

  return {
    value: {
      assessments: page.items,
      items: page.items,
      totalCount: page.totalCount,
      truncated: page.truncated,
      nextCursor: page.nextCursor,
    },
  };
}

async function runGetAssessmentFindings(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["runId", "limit", "cursor"]);
  if (keysError !== null) return { error: keysError };
  const runId = validatePositiveInteger(args.runId, "runId");
  if (!runId.ok) return { error: runId.error };
  const limit = validateLimit(args.limit, MAX_TOOL_ITEMS);
  if (!limit.ok) return { error: limit.error };
  const offset = decodeOffsetCursor(args.cursor);
  if (!offset.ok) return { error: offset.error };

  const row = await data.getAssessment(tenantId, runId.value);
  if (row === null) {
    return {
      value: {
        assessment: null,
        items: [],
        totalCount: 0,
        truncated: false,
        nextCursor: null,
      },
    };
  }
  const detail = assessmentDetail(row, offset.value, limit.value);
  return {
    value: {
      assessment: detail.assessment,
      items: detail.page.items,
      totalCount: detail.page.totalCount,
      truncated: detail.page.truncated,
      nextCursor: detail.page.nextCursor,
    },
  };
}

async function runListAlertHistory(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["policyDomain", "severity", "limit", "cursor"]);
  if (keysError !== null) return { error: keysError };
  const policyDomain = validateOptionalDomain(args.policyDomain, "policyDomain");
  if (!policyDomain.ok) return { error: policyDomain.error };
  const severity = validateOptionalEnum(args.severity, "severity", ALERT_SEVERITIES);
  if (!severity.ok) return { error: severity.error };
  const limit = validateLimit(args.limit);
  if (!limit.ok) return { error: limit.error };
  const offset = decodeOffsetCursor(args.cursor);
  if (!offset.ok) return { error: offset.error };

  const listAlertHistoryPage = data.listAlertHistoryPage;
  const page =
    listAlertHistoryPage !== undefined
      ? await loadNativePage(
          () =>
            listAlertHistoryPage(tenantId, {
              ...(policyDomain.value === undefined ? {} : { policyDomain: policyDomain.value }),
              ...(severity.value === undefined ? {} : { severity: severity.value }),
              limit: limit.value,
              offset: offset.value,
            }),
          limit.value,
          offset.value,
          alertSummary,
        )
      : paginateItems(
          (
            await data.listAlertHistory(tenantId, {
              ...(policyDomain.value === undefined ? {} : { policyDomain: policyDomain.value }),
              ...(severity.value === undefined ? {} : { severity: severity.value }),
              limit: offset.value === 0 ? limit.value : offset.value + limit.value,
            })
          ).map(alertSummary),
          { offset: offset.value, limit: limit.value },
        );

  return {
    value: {
      alerts: page.items,
      items: page.items,
      totalCount: page.totalCount,
      truncated: page.truncated,
      nextCursor: page.nextCursor,
    },
  };
}

async function runGetOverview(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, []);
  if (keysError !== null) return { error: keysError };
  if (data.getOverview === undefined) {
    return { error: "Overview data source is not configured." };
  }
  const raw = await data.getOverview(tenantId);
  return { value: projectOverviewPayload(raw) };
}

async function runGetDomainPosture(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["policyDomain"]);
  if (keysError !== null) return { error: keysError };
  const policyDomain = validateRequiredDomain(args.policyDomain, "policyDomain");
  if (!policyDomain.ok) return { error: policyDomain.error };
  if (data.getDomainPosture === undefined) {
    return { error: "Domain posture data source is not configured." };
  }
  const raw = await data.getDomainPosture(tenantId, policyDomain.value);
  if (raw === null) {
    return { value: { found: false, policyDomain: policyDomain.value, posture: null } };
  }
  return {
    value: { found: true, policyDomain: policyDomain.value, posture: sanitizeDomainPosture(raw) },
  };
}

async function runGetReportDetail(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["reportId", "limit", "cursor"]);
  if (keysError !== null) return { error: keysError };
  const reportId = validatePositiveInteger(args.reportId, "reportId");
  if (!reportId.ok) return { error: reportId.error };
  const limit = validateLimit(args.limit);
  if (!limit.ok) return { error: limit.error };
  const offset = decodeOffsetCursor(args.cursor);
  if (!offset.ok) return { error: offset.error };
  if (data.getReportDetail === undefined) {
    return { error: "Report detail data source is not configured." };
  }
  const raw = await data.getReportDetail(tenantId, reportId.value, {
    limit: limit.value,
    offset: offset.value,
  });
  if (raw === null) {
    return { value: { found: false, reportId: reportId.value, report: null } };
  }
  return {
    value: {
      found: true,
      reportId: reportId.value,
      report: sanitizeReportDetail(raw, offset.value, limit.value),
    },
  };
}

async function runGetSourceDetail(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["sourceIp", "entityKey", "limit", "cursor"]);
  if (keysError !== null) return { error: keysError };
  const sourceIp = validateOptionalString(args.sourceIp, "sourceIp", 64);
  if (!sourceIp.ok) return { error: sourceIp.error };
  if (sourceIp.value !== undefined && !IP_PATTERN.test(sourceIp.value)) {
    return { error: "Invalid parameter 'sourceIp': must be a valid IPv4 or IPv6 address." };
  }
  const entityKey = validateOptionalString(args.entityKey, "entityKey", 128);
  if (!entityKey.ok) return { error: entityKey.error };
  if (sourceIp.value === undefined && entityKey.value === undefined) {
    return {
      error: "Missing required parameter 'sourceIp' or 'entityKey': provide at least one.",
    };
  }
  if (sourceIp.value !== undefined && entityKey.value !== undefined) {
    return {
      error: "Invalid parameters 'sourceIp' and 'entityKey': provide only one per request.",
    };
  }
  const limit = validateLimit(args.limit);
  if (!limit.ok) return { error: limit.error };
  const offset = decodeOffsetCursor(args.cursor);
  if (!offset.ok) return { error: offset.error };
  if (data.getSourceDetail === undefined) {
    return { error: "Source detail data source is not configured." };
  }
  const raw = await data.getSourceDetail(tenantId, {
    ...(sourceIp.value === undefined ? {} : { sourceIp: sourceIp.value }),
    ...(entityKey.value === undefined ? {} : { entityKey: entityKey.value }),
    limit: limit.value,
    offset: offset.value,
  });
  if (raw === null) {
    return { value: { found: false, source: null } };
  }
  return { value: { found: true, source: sanitizeSourceDetail(raw, offset.value, limit.value) } };
}

async function runGetRolloutReadiness(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["policyDomain", "limit", "cursor"]);
  if (keysError !== null) return { error: keysError };
  const policyDomain = validateOptionalDomain(args.policyDomain, "policyDomain");
  if (!policyDomain.ok) return { error: policyDomain.error };
  const limit = validateLimit(args.limit);
  if (!limit.ok) return { error: limit.error };
  const offset = decodeOffsetCursor(args.cursor);
  if (!offset.ok) return { error: offset.error };
  if (data.getRolloutReadiness === undefined) {
    return { error: "Rollout readiness data source is not configured." };
  }
  const rows = await data.getRolloutReadiness(tenantId, {
    ...(policyDomain.value === undefined ? {} : { policyDomain: policyDomain.value }),
  });
  const filtered =
    policyDomain.value === undefined
      ? rows
      : rows.filter((entry) => {
          const obj = record(entry);
          return (
            typeof obj?.policyDomain === "string" &&
            obj.policyDomain.toLowerCase() === policyDomain.value
          );
        });
  const sanitized = filtered.map(sanitizeRolloutItem);
  if (policyDomain.value !== undefined) {
    const single = sanitized[0] ?? null;
    if (single === null) {
      return { value: { found: false, policyDomain: policyDomain.value, readiness: null } };
    }
    const blockers = Array.isArray(single.blockers) ? single.blockers : [];
    const blockerPage = paginateItems(blockers, { offset: offset.value, limit: limit.value });
    return {
      value: {
        found: true,
        policyDomain: policyDomain.value,
        readiness: {
          ...single,
          blockers: blockerPage.items,
          blockerPagination: {
            totalCount: blockerPage.totalCount,
            truncated: blockerPage.truncated,
            nextCursor: blockerPage.nextCursor,
          },
        },
      },
    };
  }
  const page = paginateItems(sanitized, { offset: offset.value, limit: limit.value });
  return {
    value: {
      items: page.items,
      totalCount: page.totalCount,
      truncated: page.truncated,
      nextCursor: page.nextCursor,
    },
  };
}

async function runListIncidents(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["status", "limit", "cursor"]);
  if (keysError !== null) return { error: keysError };
  const status = validateOptionalEnum(args.status, "status", INCIDENT_STATUSES);
  if (!status.ok) return { error: status.error };
  const limit = validateLimit(args.limit);
  if (!limit.ok) return { error: limit.error };
  const offset = decodeOffsetCursor(args.cursor);
  if (!offset.ok) return { error: offset.error };
  if (data.listIncidents === undefined) {
    return { error: "Incidents data source is not configured." };
  }
  const { items, windowTruncated } = await data.listIncidents(tenantId, {
    ...(status.value === undefined ? {} : { status: status.value }),
  });
  const page = paginateItems(items.map(incidentSummary), {
    offset: offset.value,
    limit: limit.value,
  });
  return {
    value: {
      items: page.items,
      totalCount: windowTruncated ? null : page.totalCount,
      truncated: windowTruncated || page.truncated,
      nextCursor: page.nextCursor,
      windowTruncated,
    },
  };
}

async function runGetIncident(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["incidentId", "limit", "cursor"]);
  if (keysError !== null) return { error: keysError };
  const incidentId = validateRequiredString(args.incidentId, "incidentId", 128);
  if (!incidentId.ok) return { error: incidentId.error };
  const limit = validateLimit(args.limit);
  if (!limit.ok) return { error: limit.error };
  const offset = decodeOffsetCursor(args.cursor);
  if (!offset.ok) return { error: offset.error };
  if (data.getIncident === undefined) {
    return { error: "Incidents data source is not configured." };
  }
  const raw = await data.getIncident(tenantId, incidentId.value);
  if (raw === null) {
    return { value: { found: false, incidentId: incidentId.value, incident: null } };
  }
  return {
    value: {
      found: true,
      incidentId: incidentId.value,
      incident: sanitizeIncidentDetail(raw, offset.value, limit.value),
    },
  };
}

async function runGetTlsHealth(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["policyDomain", "days"]);
  if (keysError !== null) return { error: keysError };
  const policyDomain = validateRequiredDomain(args.policyDomain, "policyDomain");
  if (!policyDomain.ok) return { error: policyDomain.error };
  const days = validateLimit(args.days, 30, 90);
  if (!days.ok) {
    return { error: "Invalid parameter 'days': must be an integer between 1 and 90." };
  }
  if (data.getTlsHealth === undefined) {
    return { error: "TLS health data source is not configured." };
  }
  const raw = await data.getTlsHealth(tenantId, {
    policyDomain: policyDomain.value,
    days: days.value,
  });
  return { value: sanitizeTlsHealth(raw, policyDomain.value, days.value) };
}

async function runGetIngestDiagnostics(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, []);
  if (keysError !== null) return { error: keysError };
  if (data.getIngestDiagnostics === undefined) {
    return { error: "Ingest diagnostics data source is not configured." };
  }
  const raw = await data.getIngestDiagnostics(tenantId);
  return { value: sanitizeIngestDiagnostics(raw) };
}

async function runListPendingChanges(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["policyDomain", "state", "limit", "cursor"]);
  if (keysError !== null) return { error: keysError };
  const policyDomain = validateOptionalDomain(args.policyDomain, "policyDomain");
  if (!policyDomain.ok) return { error: policyDomain.error };
  const state = validateOptionalEnum(args.state, "state", PENDING_CHANGE_STATES);
  if (!state.ok) return { error: state.error };
  const limit = validateLimit(args.limit);
  if (!limit.ok) return { error: limit.error };
  const offset = decodeOffsetCursor(args.cursor);
  if (!offset.ok) return { error: offset.error };
  if (data.listPendingChanges === undefined) {
    return { error: "Pending changes data source is not configured." };
  }
  const rows = await data.listPendingChanges(tenantId, {
    ...(policyDomain.value === undefined ? {} : { policyDomain: policyDomain.value }),
    ...(state.value === undefined ? {} : { state: state.value }),
  });
  const filtered = rows.filter((entry) => {
    const obj = record(entry);
    if (
      policyDomain.value !== undefined &&
      (typeof obj?.policyDomain !== "string" ||
        obj.policyDomain.toLowerCase() !== policyDomain.value)
    ) {
      return false;
    }
    if (state.value !== undefined && obj?.state !== state.value) return false;
    return true;
  });
  const page = paginateItems(filtered.map(pendingChangeSummary), {
    offset: offset.value,
    limit: limit.value,
  });
  return {
    value: {
      items: page.items,
      totalCount: page.totalCount,
      truncated: page.truncated,
      nextCursor: page.nextCursor,
    },
  };
}

async function runSearchPosture(
  args: Record<string, unknown>,
  tenantId: string,
  data: McpDataSource,
): Promise<ToolExecutionResult> {
  const keysError = validateAllowedKeys(args, ["query"]);
  if (keysError !== null) return { error: keysError };
  const query = validateRequiredString(args.query, "query", 128);
  if (!query.ok) return { error: query.error };
  if (data.searchPosture === undefined) {
    return { error: "Search data source is not configured." };
  }
  const raw = await data.searchPosture(tenantId, query.value);
  return { value: sanitizeSearchResult(raw, query.value) };
}

async function loadNativePage<T>(
  loader: () => Promise<McpPageResult>,
  limit: number,
  offset: number,
  mapper: (value: unknown) => T,
) {
  const result = await loader();
  const mapped = result.items.map(mapper);
  return paginateItems(mapped, {
    offset,
    limit,
    totalCount: result.totalCount,
    sliceFromZero: true,
    ...(result.hasMore === undefined ? {} : { hasMore: result.hasMore }),
  });
}

export function domainSummary(value: unknown): Record<string, unknown> {
  const row = record(value) ?? {};
  const intentionallyNonSending = row.intentionallyNonSending ?? row.intentionally_non_sending;
  return {
    domain: safeString(row.domain),
    addedAt: safeNullableString(row.addedAt ?? row.added_at),
    active: row.active === true || row.is_active === 1,
    intentionallyNonSending:
      intentionallyNonSending === null || intentionallyNonSending === undefined
        ? null
        : intentionallyNonSending === true || intentionallyNonSending === 1,
  };
}

function reportSummary(value: unknown): Record<string, unknown> {
  const row = record(value) ?? {};
  return pick(row, [
    "id",
    "reportType",
    "policyDomain",
    "periodStart",
    "periodEnd",
    "receivedAt",
    "recordCount",
  ]);
}

function sourceSummary(value: unknown): Record<string, unknown> {
  const row = record(value) ?? {};
  const unresolved = row.attribution === "unresolved";
  return {
    name: unresolved ? "Unresolved source" : safeString(row.name),
    attribution: safeString(row.attribution),
    weak: row.weak === true,
    decision: safeString(row.decision),
    proposedDecision: safeNullableString(row.proposedDecision),
    hasDecisionConflict: typeof row.decisionConflict === "string" && row.decisionConflict !== "",
    messageCount: safeNumber(row.messageCount),
    compliancePercent: safeNullableNumber(row.compliancePercent),
  };
}

function assessmentSummary(value: unknown): Record<string, unknown> {
  const row = record(value) ?? {};
  return pick(row, [
    "id",
    "policyDomain",
    "startedAt",
    "finishedAt",
    "score",
    "grade",
    "outcome",
    "errorCode",
  ]);
}

function assessmentDetail(value: unknown, offset: number, limit: number) {
  const row = record(value) ?? {};
  const allFindings = Array.isArray(row.findings) ? row.findings : [];
  const mapped = allFindings.map((finding) => {
    const item = record(finding) ?? {};
    return {
      checkId: safeString(item.checkId, 128),
      status: safeString(item.status, 32),
      severity: safeString(item.severity, 32),
      observed: boundedDiagnosticString(item.observed),
      expected: boundedDiagnosticString(item.expected),
      detail: boundedDiagnosticString(item.detail),
    };
  });
  const page = paginateItems(mapped, { offset, limit });
  return {
    assessment: {
      ...assessmentSummary(row),
      findings: page.items,
      totalCount: page.totalCount,
      truncated: page.truncated,
      nextCursor: page.nextCursor,
    },
    page,
  };
}

function alertSummary(value: unknown): Record<string, unknown> {
  const row = record(value) ?? {};
  return {
    ...pick(row, [
      "eventId",
      "ruleId",
      "ruleType",
      "policyDomain",
      "eventType",
      "severity",
      "createdAt",
      "deliveryState",
    ]),
    detail: boundedDiagnosticString(row.detail),
  };
}

export function projectOverviewPayload(raw: unknown): Record<string, unknown> {
  const obj = record(raw) ?? {};
  const attention = Array.isArray(obj.attention)
    ? obj.attention.slice(0, MAX_TOOL_ITEMS).map((item) => {
        const entry = record(item) ?? {};
        const recordsToReview = Array.isArray(entry.recordsToReview)
          ? entry.recordsToReview.slice(0, 10).map((rec) => {
              const r = record(rec) ?? {};
              return {
                kind: safeString(r.kind, 64),
                name: safeString(r.name, 256),
                status: safeString(r.status, 32),
              };
            })
          : [];
        return {
          policyDomain: safeString(entry.policyDomain, 253),
          state: safeString(entry.state, 32),
          status: safeString(entry.status, 32),
          stale: entry.stale === true,
          observedAt: safeNullableString(entry.observedAt, 64),
          actionNeededCount: safeNumber(entry.actionNeededCount),
          uncheckedCount: safeNumber(entry.uncheckedCount),
          recordsToReview,
        };
      })
    : [];

  const alignmentTrend = Array.isArray(obj.alignmentTrend)
    ? obj.alignmentTrend.slice(0, 31).map((day) => {
        const entry = record(day) ?? {};
        return {
          day: safeString(entry.day, 16),
          alignedPassRate: safeNullableNumber(entry.alignedPassRate),
          evaluatedMessages: safeNumber(entry.evaluatedMessages),
        };
      })
    : [];

  const recentActivity = Array.isArray(obj.recentActivity)
    ? obj.recentActivity.slice(0, 10).map((item) => {
        const entry = record(item) ?? {};
        return {
          id: safeString(entry.id, 64),
          kind: safeString(entry.kind, 32),
          title: safeString(entry.title, 128),
          detail: boundedDiagnosticString(entry.detail, 256),
          occurredAt: safeString(entry.occurredAt, 64),
          tone: safeString(entry.tone, 32),
        };
      })
    : [];

  const origins = record(obj.authenticityOrigins);
  const sanitizePop = (value: unknown) => {
    const pop = record(value) ?? {};
    return {
      messageVolume: safeNumber(pop.messageVolume),
      alignedPassRate: safeNullableNumber(pop.alignedPassRate),
      sendingSources: safeNumber(pop.sendingSources),
    };
  };

  return {
    monitoredDomains: safeNumber(obj.monitoredDomains),
    messageVolume: safeNumber(obj.messageVolume),
    alignedPassRate: safeNullableNumber(obj.alignedPassRate),
    sendingSources: safeNumber(obj.sendingSources),
    undeliverableAlertRules: safeNumber(obj.undeliverableAlertRules),
    authenticityOrigins:
      origins === null
        ? null
        : {
            authenticallyIncluded: sanitizePop(origins.authenticallyIncluded),
            operatorIncluded: sanitizePop(origins.operatorIncluded),
            unassessed: sanitizePop(origins.unassessed),
          },
    attentionCount: Array.isArray(obj.attention) ? obj.attention.length : 0,
    attentionTruncated: Array.isArray(obj.attention) && obj.attention.length > MAX_TOOL_ITEMS,
    attention,
    alignmentTrend,
    recentActivity,
  };
}

export function sanitizeDomainPosture(raw: unknown): Record<string, unknown> {
  const obj = record(raw) ?? {};
  const token = typeof obj.reportToken === "string" ? obj.reportToken : null;
  const redact = (value: unknown): string | null => {
    const text = boundedDiagnosticString(value, 512);
    if (text === null) return null;
    return token !== null && token !== "" ? text.replaceAll(token, "<report-token>") : text;
  };
  const verification = record(obj.verification);
  const health = record(obj.health);
  const rollout = record(obj.rollout);
  const hostedSpf = record(obj.hostedSpf);
  const hostedMtaSts = record(obj.hostedMtaSts);
  const hostedBimi = record(obj.hostedBimi);

  const requiredRecords = Array.isArray(obj.requiredRecords)
    ? obj.requiredRecords.slice(0, 20).map((item) => {
        const r = record(item) ?? {};
        return {
          kind: safeString(r.kind, 64),
          name: safeString(r.name, 256),
          type: safeString(r.type, 16),
          value: redact(r.value),
          status: safeNullableString(r.status, 32),
        };
      })
    : [];

  return {
    domain: safeString(obj.domain, 253),
    active: obj.active === true || obj.isActive === true,
    ingestMode: safeNullableString(obj.ingestMode, 32),
    addedAt: safeNullableString(obj.addedAt, 64),
    intentionallyNonSending:
      obj.intentionallyNonSending === null || obj.intentionallyNonSending === undefined
        ? null
        : obj.intentionallyNonSending === true,
    health:
      health === null
        ? null
        : {
            status: safeString(health.status, 32),
            isStale: health.isStale === true,
            observedAt: safeNullableString(health.observedAt, 64),
            actionNeededCount: safeNumber(health.actionNeededCount),
            uncheckedCount: safeNumber(health.uncheckedCount),
          },
    verification:
      verification === null
        ? null
        : {
            status: safeString(verification.status, 32),
            observedAt: safeNullableString(verification.observedAt, 64),
            records: Array.isArray(verification.records)
              ? verification.records.slice(0, 20).map((item) => {
                  const rec = record(item) ?? {};
                  return {
                    kind: safeString(rec.kind, 64),
                    name: safeString(rec.name, 256),
                    status: safeString(rec.status, 32),
                    observedValue: redact(rec.observedValue ?? rec.observed),
                    detail: redact(rec.detail),
                  };
                })
              : [],
          },
    requiredRecords,
    rollout:
      rollout === null
        ? null
        : {
            stage: safeString(rollout.stage ?? rollout.kind, 32),
            label: safeNullableString(rollout.label, 128),
            policy: safeNullableString(rollout.policy, 32),
            effectivePolicy: safeNullableString(rollout.effectivePolicy, 32),
            daysInStage: safeNullableNumber(rollout.daysInStage),
            isStalled: rollout.isStalled === true,
            recommendation: safeNullableString(rollout.recommendation, 32),
            suitableForEnforcement:
              typeof rollout.suitableForEnforcement === "boolean"
                ? rollout.suitableForEnforcement
                : null,
          },
    hostedSpf:
      hostedSpf === null
        ? null
        : {
            configured: hostedSpf.configured !== false,
            status: safeNullableString(hostedSpf.status, 32),
            targetName: safeNullableString(hostedSpf.targetName, 253),
            lastVerifiedAt: safeNullableString(hostedSpf.lastVerifiedAt, 64),
            failureCode: safeNullableString(hostedSpf.failureCode, 64),
            lookupCountBefore: safeNullableNumber(hostedSpf.lookupCountBefore),
            lookupCountAfter: safeNullableNumber(hostedSpf.lookupCountAfter),
            voidLookupCount: safeNullableNumber(hostedSpf.voidLookupCount),
          },
    hostedMtaSts:
      hostedMtaSts === null
        ? null
        : {
            status: safeString(hostedMtaSts.status, 32),
            discovery: safeNullableString(hostedMtaSts.discovery, 32),
            policyId: safeNullableString(hostedMtaSts.policyId, 64),
            mode: safeNullableString(hostedMtaSts.mode, 32),
            maxAge: safeNullableNumber(hostedMtaSts.maxAge),
            mxPatterns: Array.isArray(hostedMtaSts.mxPatterns)
              ? hostedMtaSts.mxPatterns.slice(0, 20).map((item) => safeString(item, 253))
              : [],
            publishedAt: safeNullableString(hostedMtaSts.publishedAt, 64),
          },
    hostedBimi:
      hostedBimi === null
        ? null
        : {
            configured: hostedBimi.configured === true,
            hasLogo: hostedBimi.hasLogo === true,
            hasCertificate: hostedBimi.hasCertificate === true,
            logoSha256: safeNullableString(hostedBimi.logoSha256, 128),
            certificateSha256: safeNullableString(hostedBimi.certificateSha256, 128),
          },
  };
}

function sanitizeReportDetail(
  raw: unknown,
  offset: number,
  limit: number,
): Record<string, unknown> {
  const obj = record(raw) ?? {};
  const metadata = reportSummary(obj.metadata ?? obj);
  const authenticityRaw = record(obj.authenticity);
  const authenticity =
    authenticityRaw === null
      ? null
      : {
          state: safeNullableString(authenticityRaw.state, 32),
          label: safeNullableString(authenticityRaw.label, 128),
          detail: boundedDiagnosticString(authenticityRaw.detail, 512),
          spfAligned:
            typeof authenticityRaw.spfAligned === "boolean" ? authenticityRaw.spfAligned : null,
          dkimAligned:
            typeof authenticityRaw.dkimAligned === "boolean" ? authenticityRaw.dkimAligned : null,
          confidenceScore: safeNullableNumber(authenticityRaw.confidenceScore),
          flagged: typeof authenticityRaw.flagged === "boolean" ? authenticityRaw.flagged : null,
          effectiveDisposition: safeNullableString(authenticityRaw.effectiveDisposition, 32),
          assessedAt: safeNullableString(authenticityRaw.assessedAt, 64),
        };

  const alignmentRaw = record(obj.alignmentBreakdown);
  const alignmentBreakdown =
    alignmentRaw === null
      ? null
      : {
          totalMessages: safeNumber(alignmentRaw.totalMessages),
          compliantMessages: safeNumber(alignmentRaw.compliantMessages),
          failedMessages: safeNumber(alignmentRaw.failedMessages),
          unknownMessages: safeNumber(alignmentRaw.unknownMessages),
          alignedPassRate: safeNullableNumber(alignmentRaw.alignedPassRate),
          buckets: Array.isArray(alignmentRaw.buckets)
            ? alignmentRaw.buckets.slice(0, 10).map((bucket) => {
                const b = record(bucket) ?? {};
                return {
                  key: safeString(b.key, 32),
                  label: safeString(b.label, 64),
                  messageCount: safeNumber(b.messageCount),
                  percentage: safeNullableNumber(b.percentage),
                  compliant: typeof b.compliant === "boolean" ? b.compliant : null,
                };
              })
            : [],
        };

  const rawRows = Array.isArray(obj.rows) ? obj.rows : [];
  const totalRows =
    typeof obj.totalRows === "number" && Number.isSafeInteger(obj.totalRows)
      ? obj.totalRows
      : rawRows.length;
  const rowsSanitized = rawRows.map((entry) => {
    const row = record(entry) ?? {};
    return {
      rowId: safeNullableNumber(row.rowId ?? row.id),
      sourceIp: safeString(row.sourceIp, 64),
      count: safeNumber(row.count),
      disposition: safeNullableString(row.disposition, 32),
      dkimEvaluated: safeString(row.dkimEvaluated, 32),
      spfEvaluated: safeString(row.spfEvaluated, 32),
      headerFrom: safeNullableString(row.headerFrom, 253),
      dkimAuth: Array.isArray(row.dkimAuth)
        ? row.dkimAuth.slice(0, 10).map((auth) => {
            const a = record(auth) ?? {};
            return {
              domain: safeNullableString(a.domain, 253),
              selector: safeNullableString(a.selector, 128),
              result: safeString(a.result, 32),
            };
          })
        : [],
      spfAuth: Array.isArray(row.spfAuth)
        ? row.spfAuth.slice(0, 10).map((auth) => {
            const a = record(auth) ?? {};
            return {
              domain: safeNullableString(a.domain, 253),
              scope: safeNullableString(a.scope, 32),
              result: safeString(a.result, 32),
            };
          })
        : [],
    };
  });
  const rowsPage = paginateItems(rowsSanitized, {
    offset,
    limit,
    totalCount: totalRows,
    sliceFromZero: obj.rowsAlreadyPaged === true,
  });

  // Strict privacy allowlist for DMARC failure reports: NEVER expose raw body, subject,
  // unnamed headers, or full email local-parts.
  const failureRaw = record(obj.failureReport);
  const failureReport =
    failureRaw === null
      ? null
      : {
          id: safeNullableNumber(failureRaw.id),
          receivedAt: safeNullableString(failureRaw.receivedAt, 64),
          feedbackType: safeNullableString(failureRaw.feedbackType, 64),
          authFailure: Array.isArray(failureRaw.authFailure)
            ? failureRaw.authFailure.slice(0, 10).map((item) => safeString(item, 64))
            : [],
          identityAlignment: safeNullableString(failureRaw.identityAlignment, 64),
          deliveryResult: safeNullableString(failureRaw.deliveryResult, 64),
          reportedDomain: safeNullableString(failureRaw.reportedDomain, 253),
          sourceIp: safeNullableString(failureRaw.sourceIp, 64),
          arrivalDate: safeNullableString(failureRaw.arrivalDate, 64),
          originalMailFromDomain: safeNullableString(failureRaw.originalMailFromDomain, 253),
          originalRcptToDomain: safeNullableString(failureRaw.originalRcptToDomain, 253),
          dkimDomain: safeNullableString(failureRaw.dkimDomain, 253),
          dkimSelector: safeNullableString(failureRaw.dkimSelector, 128),
          dkimIdentityDomain: safeNullableString(failureRaw.dkimIdentityDomain, 253),
          spfDns: safeNullableString(failureRaw.spfDns, 253),
          schemaGeneration: safeNullableString(failureRaw.schemaGeneration, 32),
          redactedFields: ["messageBody", "subject", "unnamedHeaders", "addressLocalParts"],
        };

  const policyPage = Array.isArray(obj.tlsPolicies)
    ? paginateItems(obj.tlsPolicies, {
        offset,
        limit,
        totalCount:
          typeof obj.totalTlsPolicies === "number" ? obj.totalTlsPolicies : obj.tlsPolicies.length,
        sliceFromZero: obj.tlsPoliciesAlreadyPaged === true,
      })
    : undefined;
  const tlsPolicies =
    policyPage === undefined
      ? undefined
      : {
          ...policyPage,
          items: policyPage.items.map((entry) => {
            const p = record(entry) ?? {};
            return {
              policyType: safeString(p.policyType, 32),
              policyDomain: safeString(p.policyDomain, 253),
              mxHost: safeNullableString(p.mxHost, 253),
              successfulSessions: safeNumber(p.successfulSessions),
              failedSessions: safeNumber(p.failedSessions),
            };
          }),
        };

  return {
    metadata,
    authenticity,
    ...(alignmentBreakdown === null ? {} : { alignmentBreakdown }),
    rows: rowsPage,
    ...(failureReport === null ? {} : { failureReport }),
    ...(tlsPolicies === undefined ? {} : { tlsPolicies }),
  };
}

function sanitizeSourceDetail(
  raw: unknown,
  offset: number,
  limit: number,
): Record<string, unknown> {
  const obj = record(raw) ?? {};
  const kind = obj.kind === "entity" ? "entity" : "ip";
  if (kind === "entity") {
    const rawAddresses = Array.isArray(obj.addresses) ? obj.addresses : [];
    const mappedAddresses = rawAddresses.map((entry) => {
      const a = record(entry) ?? {};
      return {
        ip: safeString(a.ip, 64),
        ptr: safeNullableString(a.ptr, 253),
        asn: safeNullableNumber(a.asn),
        networkOperator: safeNullableString(a.networkOperator, 128),
        firstSeen: safeNullableString(a.firstSeen, 64),
        lastSeen: safeNullableString(a.lastSeen, 64),
        messageCount: safeNumber(a.messageCount),
        passingMessages: safeNumber(a.passingMessages),
      };
    });
    const addressPage = paginateItems(mappedAddresses, {
      offset,
      limit,
      totalCount:
        typeof obj.totalAddresses === "number" ? obj.totalAddresses : mappedAddresses.length,
      sliceFromZero: obj.addressesAlreadyPaged === true,
    });
    return {
      kind: "entity",
      key: safeString(obj.key, 128),
      name: safeString(obj.name, 128),
      attribution: safeString(obj.attribution, 32),
      weak: obj.weak === true,
      decision: safeString(obj.decision, 32),
      proposedDecision: safeNullableString(obj.proposedDecision, 32),
      hasDecisionConflict: typeof obj.decisionConflict === "string" && obj.decisionConflict !== "",
      messageCount: safeNumber(obj.messageCount),
      compliancePercent: safeNullableNumber(obj.compliancePercent),
      addresses: addressPage,
    };
  }

  const attribution = record(obj.source) ?? obj;
  const decision = record(obj.decision);
  const forwarding = record(obj.forwarding);
  const signals = Array.isArray(forwarding?.signals)
    ? forwarding.signals
        .slice(0, 10)
        .map((signal) => boundedDiagnosticString(signal, 256))
        .filter((signal): signal is string => signal !== null)
    : [];
  const rawObservations = Array.isArray(obj.observations)
    ? obj.observations
    : Array.isArray(obj.history)
      ? obj.history
      : [];
  const mappedObservations = rawObservations.map((entry) => {
    const obs = record(entry) ?? {};
    return {
      rowId: safeNullableNumber(obs.rowId),
      reportId: safeNullableNumber(obs.reportId),
      policyDomain: safeString(obs.policyDomain, 253),
      periodStart: safeNumber(obs.periodStart),
      periodEnd: safeNumber(obs.periodEnd),
      messageCount: safeNumber(obs.messageCount),
      disposition: safeNullableString(obs.disposition, 32),
      dkimEvaluated: safeString(obs.dkimEvaluated, 32),
      spfEvaluated: safeString(obs.spfEvaluated, 32),
    };
  });
  const obsPage = paginateItems(mappedObservations, {
    offset,
    limit,
    totalCount:
      typeof obj.totalObservations === "number" ? obj.totalObservations : mappedObservations.length,
    sliceFromZero: obj.observationsAlreadyPaged === true,
  });

  return {
    kind: "ip",
    ip: safeString(attribution.ip, 64),
    ptr: safeNullableString(attribution.ptr, 253),
    fcrdnsOk: typeof attribution.fcrdnsOk === "boolean" ? attribution.fcrdnsOk : null,
    asn: safeNullableNumber(attribution.asn),
    networkOperator: safeNullableString(attribution.networkOperator ?? attribution.asOrg, 128),
    providerKey: safeNullableString(attribution.providerKey, 64),
    classification: safeNullableString(
      attribution.automaticClassification ?? attribution.classification,
      64,
    ),
    firstSeen: safeNullableString(attribution.firstSeen, 64),
    lastSeen: safeNullableString(attribution.lastSeen, 64),
    decision:
      decision === null
        ? null
        : {
            decision: safeString(decision.decision, 32),
            tags: Array.isArray(decision.tags)
              ? decision.tags.slice(0, 20).map((tag) => safeString(tag, 64))
              : [],
            mutedUntil: safeNullableString(decision.mutedUntil, 64),
            forwardingVerdict: safeNullableString(decision.forwardingVerdict, 32),
            decidedAt: safeNullableString(decision.decidedAt, 64),
          },
    forwarding:
      forwarding === null
        ? null
        : {
            likelyForwarded: forwarding.label === "likely-forwarded",
            label: safeNullableString(forwarding.label, 32),
            signals,
            confidence: safeNullableString(forwarding.confidence, 32),
            detail: boundedDiagnosticString(
              forwarding.detail ?? (signals.length ? signals.join(" ") : null),
              256,
            ),
          },
    selectors: Array.isArray(obj.selectors)
      ? obj.selectors.slice(0, 20).map((sel) => {
          const s = record(sel) ?? {};
          return {
            domain: safeString(s.domain, 253),
            selector: safeNullableString(s.selector, 128),
          };
        })
      : [],
    observations: obsPage,
  };
}

function sanitizeRolloutItem(raw: unknown): Record<string, unknown> {
  const obj = record(raw) ?? {};
  const stage = record(obj.currentStage) ?? {};
  const readiness = record(obj.readiness) ?? {};
  const window = record(obj.observationWindow) ?? {};
  const blockers = Array.isArray(obj.blockers)
    ? obj.blockers.map((entry) => {
        const b = record(entry) ?? {};
        return {
          id: safeString(b.id, 128),
          kind: safeString(b.kind, 64),
          severity: safeString(b.severity, 32),
          sourceIp: safeNullableString(b.sourceIp, 64),
          sender: safeNullableString(b.sender, 128),
          messageCount: safeNullableNumber(b.messageCount),
          detail: boundedDiagnosticString(b.detail, 256),
          remediation: boundedDiagnosticString(b.remediation, 256),
        };
      })
    : [];
  const blockingSenders = Array.isArray(obj.senderRemediations)
    ? obj.senderRemediations
        .filter((entry) => record(entry)?.blocking === true)
        .slice(0, 20)
        .map((entry) => {
          const s = record(entry) ?? {};
          return {
            rank: safeNullableNumber(s.rank),
            sourceIp: safeString(s.sourceIp, 64),
            sender: safeNullableString(s.sender, 128),
            messageCount: safeNumber(s.messageCount),
            decision: safeString(s.decision, 32),
            progress: safeString(s.progress, 32),
            detail: boundedDiagnosticString(s.detail, 256),
          };
        })
    : [];

  return {
    policyDomain: safeString(obj.policyDomain, 253),
    currentStage: {
      kind: safeString(stage.kind, 32),
      label: safeString(stage.label, 128),
      policy: safeNullableString(stage.policy, 32),
      effectivePolicy: safeNullableString(stage.effectivePolicy, 32),
      daysInStage: safeNullableNumber(stage.daysInStage),
      isStalled: stage.isStalled === true,
    },
    recommendation: safeString(obj.recommendation, 32),
    recommendationDetail: boundedDiagnosticString(obj.recommendationDetail, 256),
    observationWindow: {
      evidenceAvailability: safeString(window.evidenceAvailability, 32),
      observedDays: safeNumber(window.observedDays),
      minimumDays: safeNumber(window.minimumDays),
      adequate: window.adequate === true,
    },
    readiness: {
      state: safeNullableString(readiness.state, 32),
      suitableForEnforcement: readiness.suitableForEnforcement === true,
      hasObservedSources: readiness.hasObservedSources === true,
      blockingSourceCount: safeNullableNumber(readiness.blockingSourceCount),
      basis: boundedDiagnosticString(readiness.basis, 256),
    },
    blockerCount: blockers.length,
    blockers,
    blockingSenders,
    warnings: Array.isArray(obj.warnings)
      ? obj.warnings.slice(0, 10).map((w) => boundedDiagnosticString(w, 256))
      : [],
  };
}

function incidentSummary(value: unknown): Record<string, unknown> {
  const row = record(value) ?? {};
  const entity = record(row.sourceEntity);
  return {
    incidentId: safeString(row.incidentId, 128),
    sourceIp: safeString(row.sourceIp, 64),
    sourceNetwork: safeString(row.sourceNetwork, 64),
    sourceEntity:
      entity === null
        ? null
        : {
            key: safeString(entity.key, 128),
            name: safeString(entity.name, 128),
            decision: safeString(entity.decision, 32),
          },
    status: safeString(row.status, 32),
    openedAt: safeString(row.openedAt, 64),
    lastObservedAt: safeString(row.lastObservedAt, 64),
    resolution: boundedDiagnosticString(row.resolution, 256),
    totalVolume: safeNumber(row.totalVolume),
    observationCount: safeNumber(row.observationCount),
  };
}

function sanitizeIncidentDetail(
  raw: unknown,
  offset: number,
  limit: number,
): Record<string, unknown> {
  const row = record(raw) ?? {};
  const summary = incidentSummary(row);
  const rawEvidence = Array.isArray(row.evidence) ? row.evidence : [];
  const policyDomains = new Set<string>();
  const verdicts = new Set<string>();
  const mappedEvidence = rawEvidence.map((entry) => {
    const e = record(entry) ?? {};
    const domain = safeString(e.policyDomain, 253);
    const verdict = safeString(e.verdict, 32);
    if (domain !== "") policyDomains.add(domain);
    if (verdict !== "") verdicts.add(verdict);
    return {
      observationKey: safeString(e.observationKey, 128),
      reportId: safeNumber(e.reportId),
      sourceIp: safeString(e.sourceIp, 64),
      sourceNetwork: safeString(e.sourceNetwork, 64),
      observedAt: safeString(e.observedAt, 64),
      volume: safeNumber(e.volume),
      verdict,
      verdictQuality: safeString(e.verdictQuality, 32),
      policyDomain: domain,
      recipientDomain: safeNullableString(e.recipientDomain, 253),
      reporterOrg: safeString(e.reporterOrg, 128),
    };
  });
  const evidencePage = paginateItems(mappedEvidence, { offset, limit });
  const timeline = Array.isArray(row.timeline)
    ? row.timeline.slice(0, MAX_TOOL_ITEMS).map((entry) => {
        const t = record(entry) ?? {};
        return {
          eventId: safeString(t.eventId, 128),
          kind: safeString(t.kind, 32),
          occurredAt: safeString(t.occurredAt, 64),
          actor: redactEmailLocalPart(safeNullableString(t.actor, 128)),
          detail: boundedDiagnosticString(t.detail, 256),
        };
      })
    : [];

  return {
    ...summary,
    evidenceSummary: {
      totalObservations: mappedEvidence.length,
      totalVolume: summary.totalVolume,
      policyDomains: [...policyDomains].sort(),
      verdicts: [...verdicts].sort(),
    },
    evidence: evidencePage,
    timeline,
    timelineTruncated: Array.isArray(row.timeline) && row.timeline.length > MAX_TOOL_ITEMS,
  };
}

function sanitizeTlsHealth(
  raw: unknown,
  policyDomain: string,
  windowDays: number,
): Record<string, unknown> {
  const obj = record(raw) ?? {};
  const totals = record(obj.totals) ?? {};
  const failureTypes = Array.isArray(obj.failureTypes)
    ? obj.failureTypes.slice(0, MAX_TOOL_ITEMS).map((entry) => {
        const f = record(entry) ?? {};
        return {
          resultType: safeString(f.resultType, 64),
          failedSessions: safeNumber(f.failedSessions),
          explanation: boundedDiagnosticString(f.explanation, 256),
          registered: f.registered === true,
        };
      })
    : [];
  const failingMxHosts = Array.isArray(obj.failingMxHosts)
    ? obj.failingMxHosts.slice(0, MAX_TOOL_ITEMS).map((entry) => {
        const h = record(entry) ?? {};
        return {
          rank: safeNumber(h.rank),
          mxHost: safeString(h.mxHost, 253),
          failedSessions: safeNumber(h.failedSessions),
        };
      })
    : [];
  const certFailures = failureTypes.filter((f) => String(f.resultType).startsWith("certificate-"));
  const effectiveness = record(obj.policyEffectiveness);
  const failureSummary = record(effectiveness?.failureSummary);
  const testingToEnforce = record(effectiveness?.testingToEnforce);

  return {
    policyDomain,
    windowDays,
    receivedSince: safeNullableString(obj.receivedSince, 64),
    totals: {
      successfulSessions: safeNumber(totals.successfulSessions),
      failedSessions: safeNumber(totals.failedSessions),
    },
    reporterCount: safeNumber(obj.reporterCount),
    failureTypes,
    failingMxHosts,
    certificateHealth: {
      status:
        certFailures.length > 0
          ? "failures-observed"
          : failingMxHosts.length > 0
            ? "inconclusive"
            : "no-evidence",
      certificateFailureTypes: certFailures,
      affectedMxHostCount: failingMxHosts.length,
      limitations:
        "Certificate health reflects passive TLS-RPT observations; missing reports are not evidence of healthy delivery.",
    },
    policyEffectiveness:
      effectiveness === null
        ? null
        : {
            evidenceAvailability: safeString(effectiveness.evidenceAvailability, 32),
            servedPolicyCount: Array.isArray(effectiveness.servedPolicies)
              ? effectiveness.servedPolicies.length
              : safeNumber(effectiveness.servedPolicyCount),
            failureSummary:
              failureSummary === null
                ? null
                : {
                    policyAttributable: safeNumber(failureSummary.policyAttributable),
                    deliveryPath: safeNumber(failureSummary.deliveryPath),
                    unrelatedPolicy: safeNumber(failureSummary.unrelatedPolicy),
                    unknown: safeNumber(failureSummary.unknown),
                  },
            testingToEnforce:
              testingToEnforce === null
                ? null
                : {
                    state: safeString(testingToEnforce.state, 32),
                    policyId: safeNullableString(testingToEnforce.policyId, 64),
                    reasons: Array.isArray(testingToEnforce.reasons)
                      ? testingToEnforce.reasons
                          .slice(0, 10)
                          .map((r) => boundedDiagnosticString(r, 256))
                      : [],
                  },
          },
  };
}

function sanitizeIngestDiagnostics(raw: unknown): Record<string, unknown> {
  const obj = record(raw) ?? {};
  const window = record(obj.window);
  const totals = record(obj.totals);
  const activeUnresolved = record(totals?.activeUnresolvedPayloads);
  const provenance = record(obj.activeUnresolvedByProvenance);
  const lifecycle = record(obj.lifecycleAnnotations);
  const retained = record(obj.retainedPayloadClasses);
  const pipelineQuiet = record(obj.pipelineQuiet);
  const throughput = record(obj.throughput);
  const byDomain = Array.isArray(throughput?.byDomain)
    ? throughput.byDomain.slice(0, 20).map((entry) => {
        const row = record(entry) ?? {};
        return {
          label: safeString(row.label, 253),
          state: safeString(row.state, 32),
          parsed: safeNumber(row.parsed),
        };
      })
    : [];
  const alerts = Array.isArray(obj.pipelineAlertHistory)
    ? obj.pipelineAlertHistory.slice(0, 10).map((entry) => {
        const a = record(entry) ?? {};
        return {
          eventId: safeNumber(a.eventId),
          eventType: safeString(a.eventType, 64),
          severity: safeString(a.severity, 32),
          detail: boundedDiagnosticString(a.detail, 256),
          createdAt: safeString(a.createdAt, 64),
          deliveryState: safeString(a.deliveryState, 32),
        };
      })
    : [];

  return {
    window:
      window === null
        ? null
        : {
            days: safeNumber(window.days),
            from: safeString(window.from, 64),
            to: safeString(window.to, 64),
          },
    totals:
      totals === null
        ? null
        : {
            tenantAttributedReceivedPayloads: safeNumber(totals.tenantAttributedReceivedPayloads),
            payloadsWithAcceptedReportChildren: safeNumber(
              totals.payloadsWithAcceptedReportChildren,
            ),
            payloadAcceptanceRate: safeNumber(totals.payloadAcceptanceRate),
            activeUnresolvedPayloads: {
              currentWindow: safeNumber(activeUnresolved?.currentWindow),
              previousWindow: safeNumber(activeUnresolved?.previousWindow),
            },
            acceptedReportChildren: safeNumber(totals.acceptedReportChildren),
            resolvedClassificationRecords: safeNumber(totals.resolvedClassificationRecords),
          },
    activeUnresolvedByProvenance:
      provenance === null
        ? null
        : {
            "campaign-operator": safeNumber(provenance["campaign-operator"]),
            "structurally-invalid-non-report": safeNumber(
              provenance["structurally-invalid-non-report"],
            ),
            "standards-shaped-parser-routing-gap": safeNumber(
              provenance["standards-shaped-parser-routing-gap"],
            ),
            unavailable: safeNumber(provenance.unavailable),
          },
    lifecycleAnnotations:
      lifecycle === null
        ? null
        : {
            deduplicatedPayloads: safeNumber(lifecycle.deduplicatedPayloads),
            deadLetteredPayloads: safeNumber(lifecycle.deadLetteredPayloads),
            externalDependencyFailurePayloads: safeNumber(
              lifecycle.externalDependencyFailurePayloads,
            ),
          },
    retainedPayloadClasses:
      retained === null
        ? null
        : {
            standardsShapedNoStoredChild: safeNumber(retained.standardsShapedNoStoredChild),
            acceptedChildLifecycleHistory: safeNumber(retained.acceptedChildLifecycleHistory),
            explicitHardeningRejections: safeNumber(retained.explicitHardeningRejections),
            attachmentFreeOrNonReport: safeNumber(retained.attachmentFreeOrNonReport),
            opaqueRetryOrUnavailable: safeNumber(retained.opaqueRetryOrUnavailable),
          },
    pipelineQuiet:
      pipelineQuiet === null
        ? { status: "not-configured" }
        : {
            status: safeString(pipelineQuiet.status, 32),
            isQuiet: pipelineQuiet.isQuiet === true,
            applicableDomainCount: safeNumber(pipelineQuiet.applicableDomainCount),
            quietSinceAt: safeNullableString(pipelineQuiet.quietSinceAt, 64),
            lastSmtpReceivedAt: safeNullableString(pipelineQuiet.lastSmtpReceivedAt, 64),
            deadlineAt: safeNullableString(pipelineQuiet.deadlineAt, 64),
          },
    recentPipelineAlerts: alerts,
    throughputSummary: {
      reporterCount: Array.isArray(throughput?.byReporter) ? throughput.byReporter.length : 0,
      domainCount: Array.isArray(throughput?.byDomain) ? throughput.byDomain.length : 0,
      topDomains: byDomain,
    },
  };
}

function pendingChangeSummary(value: unknown): Record<string, unknown> {
  const row = record(value) ?? {};
  const currentValues = Array.isArray(row.currentValues)
    ? row.currentValues.slice(0, 10).map((item) => boundedDiagnosticString(item, 256))
    : [];
  const proposedValues = Array.isArray(row.proposedValues)
    ? row.proposedValues.slice(0, 10).map((item) => boundedDiagnosticString(item, 256))
    : [];
  return {
    id: safeString(row.id, 64),
    policyDomain: safeString(row.policyDomain, 253),
    recordKey: safeString(row.recordKey, 128),
    recordKind: safeString(row.recordKind, 64),
    recordName: safeString(row.recordName, 253),
    recordType: safeString(row.recordType, 16),
    currentValues,
    proposedValues,
    state: safeString(row.state, 32),
    detectedAt: safeString(row.detectedAt, 64),
    expiresAt: safeString(row.expiresAt, 64),
    decidedAt: safeNullableString(row.decidedAt, 64),
    appliedAt: safeNullableString(row.appliedAt, 64),
    verifiedAt: safeNullableString(row.verifiedAt, 64),
    failureDetail: boundedDiagnosticString(row.failureDetail, 256),
  };
}

function sanitizeSearchResult(raw: unknown, query: string): Record<string, unknown> {
  const obj = record(raw) ?? {};
  const groups = Array.isArray(obj.groups)
    ? obj.groups.slice(0, 10).map((entry) => {
        const g = record(entry) ?? {};
        const results = Array.isArray(g.results)
          ? g.results.slice(0, 20).map((item) => {
              const r = record(item) ?? {};
              return {
                label: safeString(r.label, 253),
                detail: boundedDiagnosticString(r.detail, 256),
              };
            })
          : [];
        return {
          kind: safeString(g.kind, 32),
          label: safeString(g.label, 64),
          results,
        };
      })
    : [];
  return {
    query,
    totalResults: safeNumber(obj.totalResults),
    truncated: obj.truncated === true,
    groups,
  };
}

function tool(
  name: string,
  description: string,
  properties: Readonly<Record<string, unknown>>,
  required: readonly string[] = [],
) {
  return Object.freeze({
    name,
    description,
    inputSchema: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  });
}

function limitProperty(defaultLimit = DEFAULT_TOOL_LIMIT) {
  return { type: "integer", minimum: 1, maximum: MAX_TOOL_ITEMS, default: defaultLimit };
}

function cursorProperty() {
  return { type: "string", minLength: 1, maxLength: 256 };
}

function domainProperty() {
  return { type: "string", minLength: 1, maxLength: 253 };
}
