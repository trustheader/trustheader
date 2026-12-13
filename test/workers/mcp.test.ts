import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createInIsolateRateLimiter } from "../../src/mcp/security";
import {
  handleMcpRequest,
  MCP_MAX_REQUEST_BYTES,
  MCP_MAX_RESPONSE_BYTES,
  type McpAuditSink,
  type McpDataSource,
  type McpEnvironment,
  type McpRequestOptions,
} from "../../src/workers/mcp";

const TOKEN = "test-token-with-enough-entropy";
const TENANT = "tenant-a";

const EXPECTED_TOOL_NAMES = [
  "list_domains",
  "list_reports",
  "list_sources",
  "list_assessments",
  "get_assessment_findings",
  "list_alert_history",
  "get_overview",
  "get_domain_posture",
  "get_report_detail",
  "get_source_detail",
  "get_rollout_readiness",
  "list_incidents",
  "get_incident",
  "get_tls_health",
  "get_ingest_diagnostics",
  "list_pending_changes",
  "search_posture",
] as const;

describe("read-only MCP Worker", () => {
  it("fails closed when the token is missing, wrong, or not configured", async () => {
    const data = dataSource();
    const missing = await handleMcpRequest(
      mcpRequest(initialize(), { authorization: undefined }),
      environment(),
      requestOptions({ data }),
    );
    const wrong = await handleMcpRequest(
      mcpRequest(initialize(), { authorization: "Bearer wrong" }),
      environment(),
      requestOptions({ data }),
    );
    const unconfigured = await handleMcpRequest(
      mcpRequest(initialize()),
      { DEFAULT_TENANT_ID: TENANT },
      requestOptions({ data }),
    );

    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unconfigured.status).toBe(503);
    expect(data.listDomains).not.toHaveBeenCalled();
  });

  it("prefers the MCP token from Secrets Store over the direct binding", async () => {
    const store = { get: vi.fn(() => Promise.resolve(TOKEN)) };
    const response = await handleMcpRequest(
      mcpRequest(initialize()),
      {
        MCP_AUTH_TOKEN: "direct-token-must-not-win",
        MCP_AUTH_TOKEN_STORE: store,
        DEFAULT_TENANT_ID: TENANT,
      },
      requestOptions({ data: dataSource() }),
    );

    expect(response.status).toBe(200);
    expect(store.get).toHaveBeenCalledOnce();
  });

  it.each([
    ["cannot be read", () => Promise.reject(new Error("store unavailable"))],
    ["is blank", () => Promise.resolve("  ")],
  ] as const)("fails closed when the configured MCP token Store binding %s", async (_case, get) => {
    const data = dataSource();
    const response = await handleMcpRequest(
      mcpRequest(initialize()),
      {
        MCP_AUTH_TOKEN: TOKEN,
        MCP_AUTH_TOKEN_STORE: { get },
        DEFAULT_TENANT_ID: TENANT,
      },
      requestOptions({ data }),
    );

    expect(response.status).toBe(503);
    expect(data.listDomains).not.toHaveBeenCalled();
  });

  it("authenticates every request, including unsupported methods", async () => {
    const unauthenticated = await handleMcpRequest(
      new Request("https://mcp.example.invalid/mcp"),
      environment(),
      requestOptions({ data: dataSource() }),
    );
    const authenticated = await handleMcpRequest(
      new Request("https://mcp.example.invalid/mcp", {
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
      environment(),
      requestOptions({ data: dataSource() }),
    );

    expect(unauthenticated.status).toBe(401);
    expect(authenticated.status).toBe(405);
    expect(authenticated.headers.get("allow")).toBe("POST");
  });

  it("negotiates protocol capabilities and exposes only read-only tools", async () => {
    const initialized = await call(initialize());
    const tools = await call({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

    expect(initialized.result.protocolVersion).toBe("2025-11-25");
    expect(initialized.result.capabilities).toEqual({
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      prompts: { listChanged: false },
    });
    expect(tools.result.tools.map((item) => item.name)).toEqual([...EXPECTED_TOOL_NAMES]);
    expect(JSON.stringify(tools)).not.toMatch(/create|update|delete|publish|mutat/iu);
  });

  it("accepts Accept: application/json without text/event-stream and handles Accept edge cases", async () => {
    const jsonOnly = await handleMcpRequest(
      mcpRequest(initialize(), { accept: "application/json" }),
      environment(),
      requestOptions({ data: dataSource() }),
    );
    const wildcard = await handleMcpRequest(
      mcpRequest(initialize(), { accept: "*/*" }),
      environment(),
      requestOptions({ data: dataSource() }),
    );
    const combined = await handleMcpRequest(
      mcpRequest(initialize(), { accept: "application/json, text/event-stream" }),
      environment(),
      requestOptions({ data: dataSource() }),
    );
    const sseOnly = await handleMcpRequest(
      mcpRequest(initialize(), { accept: "text/event-stream" }),
      environment(),
      requestOptions({ data: dataSource() }),
    );
    const zeroWeight = await handleMcpRequest(
      mcpRequest(initialize(), { accept: "application/json;q=0" }),
      environment(),
      requestOptions({ data: dataSource() }),
    );

    expect(jsonOnly.status).toBe(200);
    expect(wildcard.status).toBe(200);
    expect(combined.status).toBe(200);
    expect(sseOnly.status).toBe(406);
    expect(zeroWeight.status).toBe(406);
  });

  it("accepts optional cursor on tools/list and rejects invalid cursor with parameter-level error", async () => {
    const omitted = await call({ jsonrpc: "2.0", id: 21, method: "tools/list" });
    const zeroCursor = Buffer.from(JSON.stringify({ v: 1, o: 0 })).toString("base64url");
    const withCursor = await call({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/list",
      params: { cursor: zeroCursor },
    });
    const invalidCursor = await call({
      jsonrpc: "2.0",
      id: 23,
      method: "tools/list",
      params: { cursor: "not-valid-cursor!!!" },
    });

    expect(omitted.result.tools.length).toBe(EXPECTED_TOOL_NAMES.length);
    expect(withCursor.result.tools.length).toBe(EXPECTED_TOOL_NAMES.length);
    expect(invalidCursor.error.code).toBe(-32602);
    expect(invalidCursor.error.message).toContain("cursor");
  });

  it("rejects JSON-RPC mutation methods and mutation-shaped tool names", async () => {
    const method = await call({ jsonrpc: "2.0", id: 3, method: "resources/write", params: {} });
    const tool = await call({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "delete_domain", arguments: { domain: "example.invalid" } },
    });

    expect(method.error.code).toBe(-32601);
    expect(tool.result.isError).toBe(true);
    expect(tool.result.content[0]?.text).toBe("Unknown read-only tool.");
  });

  it("binds every data read to the configured tenant and rejects caller tenant override naming tenantId", async () => {
    const data = dataSource();
    await call(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "list_domains",
          arguments: { limit: 10 },
        },
      },
      data,
    );
    const override = await call(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "list_domains",
          arguments: { limit: 10, tenantId: "tenant-b" },
        },
      },
      data,
    );

    expect(data.listDomains).toHaveBeenCalledWith(TENANT, 10);
    expect(override.result.isError).toBe(true);
    expect(override.result.content[0]?.text).toContain("tenantId");
    expect(data.listDomains).toHaveBeenCalledTimes(1);
  });

  it("returns parameter-level validation messages naming the offending field", async () => {
    const missingDomain = await call({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "list_reports", arguments: {} },
    });
    const badLimit = await call({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: { name: "list_alert_history", arguments: { limit: 51 } },
    });
    const badSeverity = await call({
      jsonrpc: "2.0",
      id: 33,
      method: "tools/call",
      params: { name: "list_alert_history", arguments: { severity: "urgent" } },
    });
    const badRunId = await call({
      jsonrpc: "2.0",
      id: 34,
      method: "tools/call",
      params: { name: "get_assessment_findings", arguments: { runId: 0 } },
    });
    const badCursor = await call({
      jsonrpc: "2.0",
      id: 35,
      method: "tools/call",
      params: { name: "list_domains", arguments: { cursor: "bad!" } },
    });

    expect(missingDomain.result.isError).toBe(true);
    expect(missingDomain.result.content[0]?.text).toContain("policyDomain");
    expect(badLimit.result.isError).toBe(true);
    expect(badLimit.result.content[0]?.text).toContain("limit");
    expect(badSeverity.result.isError).toBe(true);
    expect(badSeverity.result.content[0]?.text).toContain("severity");
    expect(badRunId.result.isError).toBe(true);
    expect(badRunId.result.content[0]?.text).toContain("runId");
    expect(badCursor.result.isError).toBe(true);
    expect(badCursor.result.content[0]?.text).toContain("cursor");
  });

  it("includes structuredContent and cursor pagination envelopes across list tools", async () => {
    const allDomains = [
      { domain: "one.example.invalid", addedAt: "2026-01-01T00:00:00Z", is_active: 1 },
      { domain: "two.example.invalid", addedAt: "2026-01-02T00:00:00Z", is_active: 1 },
      { domain: "three.example.invalid", addedAt: "2026-01-03T00:00:00Z", is_active: 0 },
    ];
    const data = dataSource({
      listDomainsPage: vi.fn(async (_tenantId, query) => ({
        items: allDomains.slice(query.offset, query.offset + query.limit),
        totalCount: allDomains.length,
      })),
    });

    const page1 = await call(
      {
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: { name: "list_domains", arguments: { limit: 2 } },
      },
      data,
    );
    const payload1 = JSON.parse(page1.result.content[0]?.text ?? "{}") as {
      domains: { domain: string }[];
      items: { domain: string }[];
      totalCount: number;
      truncated: boolean;
      nextCursor: string | null;
    };

    expect(payload1.domains.map((d) => d.domain)).toEqual([
      "one.example.invalid",
      "two.example.invalid",
    ]);
    expect(payload1.items).toEqual(payload1.domains);
    expect(payload1.totalCount).toBe(3);
    expect(payload1.truncated).toBe(true);
    expect(payload1.nextCursor).toBeTruthy();
    expect(page1.result.structuredContent).toEqual(payload1);

    const page2 = await call(
      {
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: { name: "list_domains", arguments: { limit: 2, cursor: payload1.nextCursor } },
      },
      data,
    );
    const payload2 = JSON.parse(page2.result.content[0]?.text ?? "{}") as typeof payload1;

    expect(payload2.items.map((d) => d.domain)).toEqual(["three.example.invalid"]);
    expect(payload2.totalCount).toBe(3);
    expect(payload2.truncated).toBe(false);
    expect(payload2.nextCursor).toBeNull();
  });

  it("keeps report summaries bounded and free of reporter identities and storage keys", async () => {
    const data = dataSource({
      listReports: vi.fn().mockResolvedValue([
        {
          id: 1,
          policyDomain: "example.invalid",
          reporter_email: "operator@example.invalid",
          r2_key: "private-object-key",
        },
      ]),
    });
    const response = await call(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "list_reports",
          arguments: { policyDomain: "example.invalid", limit: 50 },
        },
      },
      data,
    );
    const text = response.result.content[0]?.text ?? "";

    expect(data.listReports).toHaveBeenCalledWith(TENANT, "example.invalid", 50);
    expect(text).not.toContain("operator@example.invalid");
    expect(text).not.toContain("private-object-key");
  });

  it("does not expose source addresses, network identifiers, or unresolved address-derived names on list_sources", async () => {
    const data = dataSource({
      listSources: vi.fn().mockResolvedValue([
        {
          key: "address:192.0.2.4",
          name: "192.0.2.4",
          attribution: "unresolved",
          weak: false,
          decision: "uncategorized",
          proposedDecision: null,
          decisionConflict: null,
          messageCount: 4,
          compliancePercent: 50,
          addresses: [{ ip: "192.0.2.4", asn: 64500 }],
        },
      ]),
    });
    const response = await call(
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "list_sources",
          arguments: { limit: 10 },
        },
      },
      data,
    );
    const text = response.result.content[0]?.text ?? "";

    expect(text).not.toMatch(/192\.0\.2\.4|64500|address:/u);
    expect(text).toContain("Unresolved source");
  });

  it("restores bounded observed/expected/detail on assessment findings and detail on alert history without leaking webhook attempts", async () => {
    const longObserved = `v=DMARC1; p=none; ${"x".repeat(700)}`;
    const longAlertDetail = `Alignment dipped below threshold: ${"y".repeat(700)}`;
    const webhookSecret = "https://hooks.example.invalid/secret/webhook-canary";
    const findings = Array.from({ length: 55 }, (_, index) => ({
      checkId: `check-${String(index + 1).padStart(2, "0")}`,
      status: index === 0 ? "fail" : "pass",
      severity: index === 0 ? "critical" : "info",
      observed: index === 0 ? longObserved : "ok",
      expected: index === 0 ? "v=DMARC1; p=reject" : "ok",
      detail: index === 0 ? "Policy is in monitoring mode." : "Passed",
    }));
    const data = dataSource({
      getAssessment: vi.fn().mockResolvedValue({
        id: 11,
        policyDomain: "example.invalid",
        findings,
      }),
      listAlertHistory: vi.fn().mockResolvedValue([
        {
          eventId: 2,
          ruleId: 3,
          ruleType: "policy-change",
          detail: longAlertDetail,
          eventKey: "internal-event-key-secret",
          attempts: [{ detail: webhookSecret, channelId: "chan-1" }],
        },
      ]),
    });

    const assessmentPage1 = await call(
      {
        jsonrpc: "2.0",
        id: 81,
        method: "tools/call",
        params: {
          name: "get_assessment_findings",
          arguments: { runId: 11, limit: 50 },
        },
      },
      data,
    );
    const parsed1 = JSON.parse(assessmentPage1.result.content[0]?.text ?? "{}") as {
      assessment: {
        findings: { observed: string; expected: string; detail: string }[];
        totalCount: number;
        truncated: boolean;
        nextCursor: string | null;
      };
      items: { checkId: string }[];
      totalCount: number;
      truncated: boolean;
      nextCursor: string | null;
    };

    expect(parsed1.totalCount).toBe(55);
    expect(parsed1.truncated).toBe(true);
    expect(parsed1.nextCursor).toBeTruthy();
    expect(parsed1.items).toHaveLength(50);
    expect(parsed1.assessment.findings[0]?.observed.length).toBeLessThanOrEqual(512);
    expect(parsed1.assessment.findings[0]?.observed).toContain("... [truncated]");
    expect(parsed1.assessment.findings[0]?.expected).toBe("v=DMARC1; p=reject");
    expect(parsed1.assessment.findings[0]?.detail).toBe("Policy is in monitoring mode.");

    const assessmentPage2 = await call(
      {
        jsonrpc: "2.0",
        id: 82,
        method: "tools/call",
        params: {
          name: "get_assessment_findings",
          arguments: { runId: 11, limit: 50, cursor: parsed1.nextCursor },
        },
      },
      data,
    );
    const parsed2 = JSON.parse(assessmentPage2.result.content[0]?.text ?? "{}") as typeof parsed1;
    expect(parsed2.items).toHaveLength(5);
    expect(parsed2.truncated).toBe(false);
    expect(parsed2.nextCursor).toBeNull();

    const alerts = await call(
      {
        jsonrpc: "2.0",
        id: 83,
        method: "tools/call",
        params: {
          name: "list_alert_history",
          arguments: { limit: 10 },
        },
      },
      data,
    );
    const alertsText = alerts.result.content[0]?.text ?? "";
    const parsedAlerts = JSON.parse(alertsText) as { alerts: { detail: string }[] };
    expect(parsedAlerts.alerts[0]?.detail.length).toBeLessThanOrEqual(512);
    expect(parsedAlerts.alerts[0]?.detail).toContain("... [truncated]");
    expect(alertsText).not.toContain(webhookSecret);
    expect(alertsText).not.toContain("internal-event-key-secret");
  });

  it("rejects oversized request bodies before parsing", async () => {
    const oversized = await handleMcpRequest(
      mcpRequest("x".repeat(MCP_MAX_REQUEST_BYTES + 1)),
      environment(),
      requestOptions({ data: dataSource() }),
    );
    expect(oversized.status).toBe(413);
  });

  it("measures serialized JSON-RPC response size after JSON escaping against the 64 KiB cap", async () => {
    // Quotes expand when JSON-escaped inside content[0].text; combined with structuredContent
    // the full serialized JSON-RPC envelope exceeds 64 KiB even though raw fields are bounded.
    const quoteHeavy = '"'.repeat(450);
    const data = dataSource({
      getAssessment: vi.fn().mockResolvedValue({
        id: 99,
        policyDomain: "example.invalid",
        findings: Array.from({ length: 30 }, (_, index) => ({
          checkId: `check-${String(index)}`,
          status: "fail",
          severity: "warn",
          observed: quoteHeavy,
          expected: quoteHeavy,
          detail: quoteHeavy,
        })),
      }),
    });

    const response = await handleMcpRequest(
      mcpRequest({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "get_assessment_findings", arguments: { runId: 99, limit: 30 } },
      }),
      environment(),
      requestOptions({ data }),
    );

    expect(response.status).toBe(200);
    expect(Number(response.headers.get("content-length"))).toBeLessThanOrEqual(
      MCP_MAX_RESPONSE_BYTES,
    );
    const body = (await response.json()) as {
      result: { isError: boolean; content: readonly { text: string }[] };
    };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]?.text).toContain("limit");
    expect(body.result.content[0]?.text).toContain("cursor");
  });

  it("enforces in-isolate rate limiting with HTTP 429 and Retry-After and recovers after window", async () => {
    let nowMs = 1_700_000_000_000;
    const limiter = createInIsolateRateLimiter({
      maxRequests: 2,
      windowMs: 30_000,
      now: () => nowMs,
    });
    const opts = requestOptions({ data: dataSource(), rateLimit: { limiter } });

    const r1 = await handleMcpRequest(mcpRequest(ping(1)), environment(), opts);
    const r2 = await handleMcpRequest(mcpRequest(ping(2)), environment(), opts);
    const r3 = await handleMcpRequest(mcpRequest(ping(3)), environment(), opts);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(Number(r3.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    const errBody = (await r3.json()) as { error: { code: number; message: string } };
    expect(errBody.error.code).toBe(-32029);

    nowMs += 31_000;
    const r4 = await handleMcpRequest(mcpRequest(ping(4)), environment(), opts);
    expect(r4.status).toBe(200);
  });

  it("enforces optional MCP_RATE_LIMITER and AUTHENTICATED_API_RATE_LIMITER bindings when present", async () => {
    const binding = { limit: vi.fn().mockResolvedValue({ success: false }) };
    const blockedByWorkerLimiter = await handleMcpRequest(
      mcpRequest(ping(1)),
      { ...environment(), MCP_RATE_LIMITER: binding },
      requestOptions({ data: dataSource(), omitRateLimit: true }),
    );
    expect(blockedByWorkerLimiter.status).toBe(429);
    expect(blockedByWorkerLimiter.headers.get("retry-after")).toBe("60");
    expect(binding.limit).toHaveBeenCalledWith({ key: `mcp:${TENANT}:default` });

    const doNamespace = {
      getByName: vi.fn(() => ({
        admit: vi.fn().mockResolvedValue({ admitted: false, retryAfterSeconds: 17 }),
      })),
    };
    const blockedByDoLimiter = await handleMcpRequest(
      mcpRequest(ping(2)),
      { ...environment(), AUTHENTICATED_API_RATE_LIMITER: doNamespace },
      requestOptions({ data: dataSource(), omitRateLimit: true }),
    );
    expect(blockedByDoLimiter.status).toBe(429);
    expect(blockedByDoLimiter.headers.get("retry-after")).toBe("17");

    const brokenBinding = { limit: vi.fn().mockRejectedValue(new Error("limiter down")) };
    const failedClosed = await handleMcpRequest(
      mcpRequest(ping(3)),
      { ...environment(), MCP_RATE_LIMITER: brokenBinding },
      requestOptions({ data: dataSource(), omitRateLimit: true }),
    );
    expect(failedClosed.status).toBe(503);
  });

  it("emits structured token-free read-only access audit logs without leaking tokens or untrusted names", async () => {
    const lines: string[] = [];
    const auditSink: McpAuditSink = {
      log: (line) => lines.push(line),
      warn: (line) => lines.push(line),
      error: (line) => lines.push(line),
    };
    const secretCanary = "secret-bearer-token-never-in-logs";

    await handleMcpRequest(
      mcpRequest(
        {
          jsonrpc: "2.0",
          id: 91,
          method: "tools/call",
          params: { name: "list_domains", arguments: { limit: 5 } },
        },
        { authorization: `Bearer ${secretCanary}` },
      ),
      { ...environment(), MCP_AUTH_TOKEN: secretCanary },
      requestOptions({ data: dataSource(), auditSink }),
    );

    await handleMcpRequest(
      mcpRequest(
        {
          jsonrpc: "2.0",
          id: 92,
          method: "tools/call",
          params: { name: "attacker_secret_tool_pii@example.invalid", arguments: {} },
        },
        { authorization: `Bearer ${secretCanary}` },
      ),
      { ...environment(), MCP_AUTH_TOKEN: secretCanary },
      requestOptions({ data: dataSource(), auditSink }),
    );

    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    const second = JSON.parse(lines[1] ?? "{}") as Record<string, unknown>;

    expect(first).toMatchObject({
      event: "mcp-access",
      worker: "mcp",
      method: "tools/call",
      target: "list_domains",
      tenant: TENANT,
      httpStatus: 200,
      outcome: "ok",
      readOnly: true,
    });
    expect(typeof first.latencyMs).toBe("number");
    expect(second).toMatchObject({
      event: "mcp-access",
      method: "tools/call",
      target: "unknown",
      outcome: "tool-error",
      readOnly: true,
    });
    expect(lines.join("\n")).not.toContain(secretCanary);
    expect(lines.join("\n")).not.toContain("attacker_secret_tool_pii@example.invalid");
  });

  it("rejects unsupported protocol versions, media types, paths, and malformed JSON", async () => {
    const version = await handleMcpRequest(
      mcpRequest(initialize(), {
        protocolVersion: "2099-01-01",
      }),
      environment(),
      requestOptions({ data: dataSource() }),
    );
    const mediaType = await handleMcpRequest(
      new Request("https://mcp.example.invalid/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" },
        body: "{}",
      }),
      environment(),
      requestOptions({ data: dataSource() }),
    );
    const pathResponse = await handleMcpRequest(
      new Request("https://mcp.example.invalid/other", {
        method: "POST",
        headers: requestHeaders(),
        body: JSON.stringify(initialize()),
      }),
      environment(),
      requestOptions({ data: dataSource() }),
    );
    const malformed = await handleMcpRequest(
      mcpRequest("{"),
      environment(),
      requestOptions({ data: dataSource() }),
    );

    expect(version.status).toBe(400);
    expect(mediaType.status).toBe(415);
    expect(pathResponse.status).toBe(404);
    expect(malformed.status).toBe(400);
  });

  it("accepts initialized notifications without creating server-side session state", async () => {
    const response = await handleMcpRequest(
      mcpRequest({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
      environment(),
      requestOptions({ data: dataSource() }),
    );

    expect(response.status).toBe(202);
    await expect(response.text()).resolves.toBe("");
  });

  it("maintains strict read-only SQL invariant across all MCP source files", () => {
    const mcpDir = path.resolve(import.meta.dirname, "../../src/mcp");
    const files = [
      path.resolve(import.meta.dirname, "../../src/workers/mcp.ts"),
      ...readdirSync(mcpDir)
        .filter((name) => name.endsWith(".ts"))
        .map((name) => path.join(mcpDir, name)),
    ];

    for (const file of files) {
      const source = readFileSync(file, "utf8");
      expect(source, `mutating SQL found in ${path.basename(file)}`).not.toMatch(
        /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE|CREATE\s+TABLE|REPLACE\s+INTO)\b/iu,
      );
    }
  });
});

function environment(): McpEnvironment {
  return { MCP_AUTH_TOKEN: TOKEN, DEFAULT_TENANT_ID: TENANT };
}

function silentAuditSink(): McpAuditSink {
  return { log: () => {}, warn: () => {}, error: () => {} };
}

function requestOptions(
  overrides: Partial<McpRequestOptions> & { omitRateLimit?: boolean } = {},
): McpRequestOptions {
  const { omitRateLimit, ...rest } = overrides;
  return {
    auditSink: silentAuditSink(),
    ...(omitRateLimit
      ? {}
      : { rateLimit: { limiter: createInIsolateRateLimiter({ maxRequests: 1_000 }) } }),
    ...rest,
  };
}

function initialize() {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    },
  };
}

function ping(id: number) {
  return { jsonrpc: "2.0", id, method: "ping" };
}

function requestHeaders() {
  return {
    authorization: `Bearer ${TOKEN}`,
    accept: "application/json",
    "content-type": "application/json",
  };
}

function mcpRequest(
  body: unknown,
  options: {
    authorization?: string | undefined;
    accept?: string | undefined;
    protocolVersion?: string;
  } = {},
) {
  const headers: Record<string, string> = requestHeaders();
  if (Object.hasOwn(options, "authorization")) {
    if (options.authorization === undefined) delete headers.authorization;
    else headers.authorization = options.authorization;
  }
  if (Object.hasOwn(options, "accept")) {
    if (options.accept === undefined) delete headers.accept;
    else headers.accept = options.accept;
  }
  if (options.protocolVersion !== undefined) {
    headers["mcp-protocol-version"] = options.protocolVersion;
  }
  return new Request("https://mcp.example.invalid/mcp", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

interface RpcTestBody {
  readonly result: {
    readonly protocolVersion: string;
    readonly capabilities: unknown;
    readonly tools: readonly { readonly name: string }[];
    readonly isError: boolean;
    readonly content: readonly { readonly text: string }[];
    readonly structuredContent?: unknown;
  };
  readonly error: { readonly code: number; readonly message: string };
}

async function call(message: unknown, data = dataSource()): Promise<RpcTestBody> {
  const response = await handleMcpRequest(
    mcpRequest(message),
    environment(),
    requestOptions({ data }),
  );
  expect(response.status).toBe(200);
  return response.json() as Promise<RpcTestBody>;
}

function dataSource(overrides: Partial<McpDataSource> = {}): McpDataSource & {
  listDomains: ReturnType<typeof vi.fn>;
} {
  return {
    listDomains: vi.fn().mockResolvedValue([]),
    listReports: vi.fn().mockResolvedValue([]),
    listSources: vi.fn().mockResolvedValue([]),
    listAssessments: vi.fn().mockResolvedValue([]),
    getAssessment: vi.fn().mockResolvedValue(null),
    listAlertHistory: vi.fn().mockResolvedValue([]),
    ...overrides,
  } as McpDataSource & { listDomains: ReturnType<typeof vi.fn> };
}
