import { createAlertRepository, createD1AlertDatabase } from "../alerting/repository";
import {
  createApiAssessmentRepository,
  createApiReportRepository,
  createD1TenantAssessmentStore,
  createD1TenantReportStore,
} from "../api/repository";
import { prepareTenantScoped, type TenantDatabase } from "../data/tenant";
import { loadSourceEntities } from "../features/sources/entities";
import { createD1SourceDatabase } from "../features/sources/repository";
import { type OtlpExportEnvironment, observeDirectOtlp } from "../observability";
import { resolveStoreFirstSecret, type SecretStoreBinding } from "../security/access";
import { createOperationContext } from "../shared/logging";

export const MCP_MAX_REQUEST_BYTES = 64 * 1024;
export const MCP_MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TOOL_ITEMS = 50;
const MCP_PATH = "/mcp";
const LATEST_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", LATEST_PROTOCOL_VERSION]);
const encoder = new TextEncoder();

export interface McpEnvironment extends OtlpExportEnvironment {
  readonly DB?: TenantDatabase;
  readonly DEFAULT_TENANT_ID?: string;
  readonly MCP_AUTH_TOKEN?: string;
  readonly MCP_AUTH_TOKEN_STORE?: SecretStoreBinding;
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
}

export interface McpRequestOptions {
  readonly data?: McpDataSource;
}

interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number;
  readonly method: string;
  readonly params?: unknown;
}

interface ToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

const TOOLS = Object.freeze([
  tool("list_domains", "List monitored domains without ingest tokens or generated addresses.", {
    limit: limitProperty(),
  }),
  tool(
    "list_reports",
    "List report summaries for one monitored domain without reporter identities or archive keys.",
    {
      policyDomain: domainProperty(),
      limit: limitProperty(),
    },
    ["policyDomain"],
  ),
  tool(
    "list_sources",
    "List aggregate sending-source entities without IP addresses, PTRs, ASNs, or operator notes.",
    {
      limit: limitProperty(),
    },
  ),
  tool(
    "list_assessments",
    "List assessment run summaries for one monitored domain.",
    {
      policyDomain: domainProperty(),
      limit: limitProperty(),
    },
    ["policyDomain"],
  ),
  tool(
    "get_assessment_findings",
    "Read the findings from one assessment run.",
    {
      runId: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    },
    ["runId"],
  ),
  tool(
    "list_alert_history",
    "List alert history without channel targets, delivery attempt details, or actor identities.",
    {
      policyDomain: domainProperty(),
      severity: { type: "string", enum: ["info", "warn", "critical"] },
      limit: limitProperty(),
    },
  ),
]);

export async function handleMcpRequest(
  request: Request,
  env: McpEnvironment,
  options: McpRequestOptions = {},
): Promise<Response> {
  let configuredToken: string | undefined;
  try {
    configuredToken = await resolveStoreFirstSecret(env.MCP_AUTH_TOKEN_STORE, env.MCP_AUTH_TOKEN, {
      secretName: "MCP_AUTH_TOKEN",
      validate: (value) => value.trim() !== "",
    });
  } catch {
    return httpError(503, -32000, "MCP authentication is unavailable");
  }
  const authentication = await authenticate(request, configuredToken);
  if (authentication !== null) return authentication;

  const url = new URL(request.url);
  if (url.pathname !== MCP_PATH || url.search !== "") return httpError(404, -32600, "Not found");
  if (request.method !== "POST") {
    return httpError(405, -32600, "Only POST is supported", { Allow: "POST" });
  }
  if (!isJsonContentType(request.headers.get("content-type"))) {
    return httpError(415, -32600, "Content-Type must be application/json");
  }
  if (!acceptsMcpResponse(request.headers.get("accept"))) {
    return httpError(406, -32600, "Accept must include application/json and text/event-stream");
  }
  const protocolVersion = request.headers.get("mcp-protocol-version") ?? "2025-03-26";
  if (!SUPPORTED_PROTOCOL_VERSIONS.has(protocolVersion)) {
    return httpError(400, -32600, "Unsupported MCP protocol version");
  }

  const body = await readBoundedBody(request);
  if (body.kind === "too-large") return httpError(413, -32600, "Request body is too large");
  if (body.kind === "invalid") return httpError(400, -32700, "Parse error");

  let value: unknown;
  try {
    value = JSON.parse(body.text);
  } catch {
    return httpError(400, -32700, "Parse error");
  }
  const message = jsonRpcRequest(value);
  if (message === null) return httpError(400, -32600, "Invalid Request");
  if (message.id === undefined) {
    return notificationResponse(message.method);
  }

  try {
    return await dispatch({ ...message, id: message.id }, env, options.data);
  } catch {
    return rpcResponse(message.id, undefined, { code: -32603, message: "Internal error" });
  }
}

function defaultDataSource(database: TenantDatabase): McpDataSource {
  const reports = createApiReportRepository(createD1TenantReportStore(database));
  const assessments = createApiAssessmentRepository(createD1TenantAssessmentStore(database));
  const sourceDatabase = createD1SourceDatabase(database as D1Database);
  const alerts = createAlertRepository(createD1AlertDatabase(database as D1Database));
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
      if (result.results.some((row) => record(row)?.tenant_id !== tenantId)) {
        throw new Error("MCP domain query crossed the tenant boundary.");
      }
      return result.results;
    },
    listReports(tenantId, policyDomain, limit) {
      return reports.listReports(tenantId, { policyDomain, limit });
    },
    async listSources(tenantId, limit) {
      return (await loadSourceEntities(sourceDatabase, tenantId)).slice(0, limit);
    },
    listAssessments(tenantId, policyDomain, limit) {
      return assessments.listAssessmentRuns(tenantId, { policyDomain, limit });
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
  };
}

async function dispatch(
  message: JsonRpcRequest & { readonly id: string | number },
  env: McpEnvironment,
  injectedData: McpDataSource | undefined,
): Promise<Response> {
  if (message.method === "initialize") {
    const params = record(message.params);
    const requested = params?.protocolVersion;
    if (typeof requested !== "string" || requested.length > 32) {
      return rpcResponse(message.id, undefined, { code: -32602, message: "Invalid params" });
    }
    return rpcResponse(message.id, {
      protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.has(requested)
        ? requested
        : LATEST_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "dmarc-reporties", version: "1.0.0" },
    });
  }
  if (message.method === "ping") return rpcResponse(message.id, {});
  if (message.method === "tools/list") {
    const params = message.params === undefined ? {} : record(message.params);
    if (params === null || Object.keys(params).length !== 0) {
      return rpcResponse(message.id, undefined, { code: -32602, message: "Invalid params" });
    }
    return rpcResponse(message.id, { tools: TOOLS });
  }
  if (message.method !== "tools/call") {
    return rpcResponse(message.id, undefined, { code: -32601, message: "Method not found" });
  }

  const call = toolCall(message.params);
  if (call === null) return toolError(message.id, "Invalid tool call.");
  const tenantId = configuredTenant(env.DEFAULT_TENANT_ID);
  if (tenantId === null) return toolError(message.id, "MCP tenant binding is not configured.");
  if (injectedData === undefined && env.DB === undefined) {
    return toolError(message.id, "MCP data binding is not configured.");
  }
  const data = injectedData ?? defaultDataSource(env.DB as TenantDatabase);
  const result = await executeTool(call, tenantId, data);
  if (result === null) return toolError(message.id, "Unknown read-only tool.");
  if ("error" in result) return toolError(message.id, result.error);
  return boundedToolResult(message.id, result.value);
}

async function executeTool(
  call: ToolCall,
  tenantId: string,
  data: McpDataSource,
): Promise<{ readonly value: unknown } | { readonly error: string } | null> {
  const args = call.arguments;
  if (call.name === "list_domains") {
    const limit = boundedLimitArgs(args, []);
    if (limit === null) return { error: "Invalid tool arguments." };
    const rows = await data.listDomains(tenantId, limit);
    return { value: { domains: rows.map(domainSummary).slice(0, limit) } };
  }
  if (call.name === "list_reports") {
    const parsed = domainAndLimitArgs(args);
    if (parsed === null) return { error: "Invalid tool arguments." };
    const rows = await data.listReports(tenantId, parsed.policyDomain, parsed.limit);
    return { value: { reports: rows.map(reportSummary).slice(0, parsed.limit) } };
  }
  if (call.name === "list_sources") {
    const limit = boundedLimitArgs(args, []);
    if (limit === null) return { error: "Invalid tool arguments." };
    const rows = await data.listSources(tenantId, limit);
    return { value: { sources: rows.map(sourceSummary).slice(0, limit) } };
  }
  if (call.name === "list_assessments") {
    const parsed = domainAndLimitArgs(args);
    if (parsed === null) return { error: "Invalid tool arguments." };
    const rows = await data.listAssessments(tenantId, parsed.policyDomain, parsed.limit);
    return { value: { assessments: rows.map(assessmentSummary).slice(0, parsed.limit) } };
  }
  if (call.name === "get_assessment_findings") {
    if (!exactKeys(args, ["runId"]) || !positiveSafeInteger(args.runId)) {
      return { error: "Invalid tool arguments." };
    }
    const row = await data.getAssessment(tenantId, args.runId);
    return { value: { assessment: row === null ? null : assessmentDetail(row) } };
  }
  if (call.name === "list_alert_history") {
    const parsed = alertArgs(args);
    if (parsed === null) return { error: "Invalid tool arguments." };
    const rows = await data.listAlertHistory(tenantId, parsed);
    return { value: { alerts: rows.map(alertSummary).slice(0, parsed.limit) } };
  }
  return null;
}

function domainSummary(value: unknown): Record<string, unknown> {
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

function assessmentDetail(value: unknown): Record<string, unknown> {
  const row = record(value) ?? {};
  const findings = Array.isArray(row.findings) ? row.findings.slice(0, MAX_TOOL_ITEMS) : [];
  return {
    ...assessmentSummary(row),
    findings: findings.map((finding) =>
      pick(record(finding) ?? {}, ["checkId", "status", "severity"]),
    ),
  };
}

function alertSummary(value: unknown): Record<string, unknown> {
  const row = record(value) ?? {};
  return pick(row, [
    "eventId",
    "ruleId",
    "ruleType",
    "policyDomain",
    "eventType",
    "severity",
    "createdAt",
    "deliveryState",
  ]);
}

function boundedToolResult(id: string | number, value: unknown): Response {
  const text = JSON.stringify(value);
  if (encoder.encode(text).byteLength > MCP_MAX_RESPONSE_BYTES / 2) {
    return toolError(id, "Tool output exceeded the response limit. Narrow the query.");
  }
  return toolResult(id, text);
}

function toolResult(id: string | number, text: string, isError = false): Response {
  return rpcResponse(id, { content: [{ type: "text", text }], isError });
}

function toolError(id: string | number, message: string): Response {
  return toolResult(id, message, true);
}

function rpcResponse(
  id: string | number,
  result?: unknown,
  error?: { readonly code: number; readonly message: string },
): Response {
  return jsonResponse(
    { jsonrpc: "2.0", id, ...(error === undefined ? { result } : { error }) },
    200,
  );
}

function httpError(
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return jsonResponse({ jsonrpc: "2.0", error: { code, message }, id: null }, status, headers);
}

function jsonResponse(
  value: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  const body = JSON.stringify(value);
  const bytes = encoder.encode(body);
  return new Response(bytes, {
    status,
    headers: {
      "cache-control": "no-store",
      "content-length": String(bytes.byteLength),
      "content-type": "application/json; charset=utf-8",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

async function authenticate(
  request: Request,
  configuredToken: string | undefined,
): Promise<Response | null> {
  const secret = configuredToken?.trim();
  if (secret === undefined || secret === "")
    return httpError(503, -32000, "MCP authentication is unavailable");
  const match = /^Bearer ([^\s]+)$/u.exec(request.headers.get("authorization") ?? "");
  const candidate = match?.[1] ?? "";
  if (!(await timingSafeEqual(candidate, secret))) {
    return httpError(401, -32001, "Unauthorized", { "WWW-Authenticate": "Bearer" });
  }
  return null;
}

async function timingSafeEqual(candidate: string, secret: string): Promise<boolean> {
  const candidateBytes = encoder.encode(candidate);
  const secretBytes = encoder.encode(secret);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?(left: ArrayBufferView, right: ArrayBufferView): boolean;
  };
  if (subtle.timingSafeEqual !== undefined) {
    const lengthsMatch = candidateBytes.byteLength === secretBytes.byteLength;
    return lengthsMatch
      ? subtle.timingSafeEqual(candidateBytes, secretBytes)
      : !subtle.timingSafeEqual(candidateBytes, candidateBytes);
  }

  // Node's Web Crypto test runtime does not yet expose the Workers primitive.
  // Hashing gives the fallback equal-width inputs and the XOR loop has no
  // data-dependent early return. Production Workers take the branch above.
  const [candidateHash, secretHash] = await Promise.all([
    subtle.digest("SHA-256", candidateBytes),
    subtle.digest("SHA-256", secretBytes),
  ]);
  const left = new Uint8Array(candidateHash);
  const right = new Uint8Array(secretHash);
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

async function readBoundedBody(
  request: Request,
): Promise<
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "too-large" }
  | { readonly kind: "invalid" }
> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > MCP_MAX_REQUEST_BYTES)) {
    return { kind: "too-large" };
  }
  if (request.body === null) return { kind: "invalid" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > MCP_MAX_REQUEST_BYTES) {
      await reader.cancel();
      return { kind: "too-large" };
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return {
      kind: "ok",
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    };
  } catch {
    return { kind: "invalid" };
  }
}

function jsonRpcRequest(value: unknown): JsonRpcRequest | null {
  const row = record(value);
  if (
    row === null ||
    row.jsonrpc !== "2.0" ||
    typeof row.method !== "string" ||
    row.method.length > 128
  )
    return null;
  if (row.id !== undefined && typeof row.id !== "string" && typeof row.id !== "number") return null;
  if (typeof row.id === "number" && !Number.isSafeInteger(row.id)) return null;
  if (!exactKeys(row, ["jsonrpc", "id", "method", "params"], true)) return null;
  return {
    jsonrpc: "2.0",
    method: row.method,
    ...(row.id === undefined ? {} : { id: row.id }),
    ...(row.params === undefined ? {} : { params: row.params }),
  };
}

function notificationResponse(method: string): Response {
  if (!method.startsWith("notifications/")) return httpError(400, -32600, "Invalid notification");
  return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
}

function toolCall(value: unknown): ToolCall | null {
  const params = record(value);
  if (
    params === null ||
    !exactKeys(params, ["name", "arguments"], true) ||
    typeof params.name !== "string"
  )
    return null;
  const args = params.arguments === undefined ? {} : record(params.arguments);
  if (args === null) return null;
  return { name: params.name, arguments: args };
}

function boundedLimitArgs(
  args: Record<string, unknown>,
  additionalKeys: readonly string[],
): number | null {
  if (!exactKeys(args, ["limit", ...additionalKeys], true)) return null;
  const limit = args.limit ?? 25;
  return positiveSafeInteger(limit) && limit <= MAX_TOOL_ITEMS ? limit : null;
}

function domainAndLimitArgs(
  args: Record<string, unknown>,
): { policyDomain: string; limit: number } | null {
  const limit = boundedLimitArgs(args, ["policyDomain"]);
  const policyDomain = normalizedDomain(args.policyDomain);
  return limit === null || policyDomain === null ? null : { policyDomain, limit };
}

function alertArgs(args: Record<string, unknown>): {
  readonly policyDomain?: string;
  readonly severity?: string;
  readonly limit: number;
} | null {
  if (!exactKeys(args, ["policyDomain", "severity", "limit"], true)) return null;
  const limit = args.limit ?? 25;
  if (!positiveSafeInteger(limit) || limit > MAX_TOOL_ITEMS) return null;
  const policyDomain =
    args.policyDomain === undefined ? undefined : normalizedDomain(args.policyDomain);
  if (policyDomain === null) return null;
  const severity = args.severity;
  if (
    severity !== undefined &&
    severity !== "info" &&
    severity !== "warn" &&
    severity !== "critical"
  )
    return null;
  return {
    limit,
    ...(policyDomain === undefined ? {} : { policyDomain }),
    ...(severity === undefined ? {} : { severity }),
  };
}

function normalizedDomain(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 253) return null;
  const domain = value.trim().toLowerCase();
  if (
    domain === "" ||
    domain.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  )
    return null;
  return domain;
}

function configuredTenant(value: string | undefined): string | null {
  const tenant = value?.trim();
  return tenant === undefined || tenant === "" || tenant.length > 128 ? null : tenant;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function exactKeys(
  row: Record<string, unknown>,
  allowed: readonly string[],
  optional = false,
): boolean {
  const allowedSet = new Set(allowed);
  return (
    Object.keys(row).every((key) => allowedSet.has(key)) &&
    (optional || Object.keys(row).length === allowed.length)
  );
}

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function safeString(value: unknown): string {
  return typeof value === "string" ? value.slice(0, 512) : "";
}

function safeNullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : safeString(value);
}

function safeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function safeNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : safeNumber(value);
}

function pick(row: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((key) => [key, safeScalar(row[key])]));
}

function safeScalar(value: unknown): string | number | boolean | null {
  if (typeof value === "string") return value.slice(0, 2048);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value;
  return null;
}

function isJsonContentType(value: string | null): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

function acceptsMcpResponse(value: string | null): boolean {
  if (value === null) return false;
  const mediaTypes = value
    .toLowerCase()
    .split(",")
    .map((part) => part.split(";", 1)[0]?.trim());
  return mediaTypes.includes("application/json") && mediaTypes.includes("text/event-stream");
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

function limitProperty() {
  return { type: "integer", minimum: 1, maximum: MAX_TOOL_ITEMS, default: 25 };
}

function domainProperty() {
  return { type: "string", minLength: 1, maxLength: 253 };
}

export default {
  fetch(request, env, context): Promise<Response> {
    const operation = createOperationContext(request.headers.get("x-correlation-id") ?? undefined);
    return observeDirectOtlp(
      {
        worker: "mcp",
        operation: "fetch",
        correlationId: operation.correlationId,
        httpMethod: request.method,
        environment: env,
        context,
      },
      (tracedEnv) => handleMcpRequest(request, tracedEnv),
    );
  },
} satisfies ExportedHandler<Cloudflare.McpEnv>;
