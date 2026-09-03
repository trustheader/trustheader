import { describe, expect, it, vi } from "vitest";

import {
  handleMcpRequest,
  MCP_MAX_REQUEST_BYTES,
  MCP_MAX_RESPONSE_BYTES,
  type McpDataSource,
} from "../../src/workers/mcp";

const TOKEN = "test-token-with-enough-entropy";
const TENANT = "tenant-a";

describe("read-only MCP Worker", () => {
  it("fails closed when the token is missing, wrong, or not configured", async () => {
    const data = dataSource();
    const missing = await handleMcpRequest(
      mcpRequest(initialize(), { authorization: undefined }),
      environment(),
      { data },
    );
    const wrong = await handleMcpRequest(
      mcpRequest(initialize(), { authorization: "Bearer wrong" }),
      environment(),
      { data },
    );
    const unconfigured = await handleMcpRequest(
      mcpRequest(initialize()),
      { DEFAULT_TENANT_ID: TENANT },
      { data },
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
      { data: dataSource() },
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
      { data },
    );

    expect(response.status).toBe(503);
    expect(data.listDomains).not.toHaveBeenCalled();
  });

  it("authenticates every request, including unsupported methods", async () => {
    const unauthenticated = await handleMcpRequest(
      new Request("https://mcp.example.invalid/mcp"),
      environment(),
      { data: dataSource() },
    );
    const authenticated = await handleMcpRequest(
      new Request("https://mcp.example.invalid/mcp", {
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
      environment(),
      { data: dataSource() },
    );

    expect(unauthenticated.status).toBe(401);
    expect(authenticated.status).toBe(405);
    expect(authenticated.headers.get("allow")).toBe("POST");
  });

  it("negotiates a supported protocol and exposes only the fixed read tool set", async () => {
    const initialized = await call(initialize());
    const tools = await call({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

    expect(initialized.result.protocolVersion).toBe("2025-11-25");
    expect(initialized.result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(tools.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "list_domains",
      "list_reports",
      "list_sources",
      "list_assessments",
      "get_assessment_findings",
      "list_alert_history",
    ]);
    expect(JSON.stringify(tools)).not.toMatch(/create|update|delete|publish|mutat/iu);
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

  it("binds every data read to the configured tenant and rejects a caller tenant override", async () => {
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
    expect(data.listDomains).toHaveBeenCalledTimes(1);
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

  it("does not expose source addresses, network identifiers, or unresolved address-derived names", async () => {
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

  it("does not expose raw assessment evidence or alert details", async () => {
    const privateValue = "mailto:token-and-identity@example.invalid";
    const data = dataSource({
      getAssessment: vi.fn().mockResolvedValue({
        id: 11,
        policyDomain: "example.invalid",
        findings: [
          {
            checkId: "dmarc-policy",
            status: "fail",
            severity: "critical",
            observed: privateValue,
            expected: privateValue,
            detail: privateValue,
          },
        ],
      }),
      listAlertHistory: vi.fn().mockResolvedValue([
        {
          eventId: 2,
          ruleId: 3,
          ruleType: "policy-change",
          detail: privateValue,
          eventKey: privateValue,
          attempts: [{ detail: privateValue }],
        },
      ]),
    });
    const assessment = await call(
      {
        jsonrpc: "2.0",
        id: 81,
        method: "tools/call",
        params: {
          name: "get_assessment_findings",
          arguments: { runId: 11 },
        },
      },
      data,
    );
    const alerts = await call(
      {
        jsonrpc: "2.0",
        id: 82,
        method: "tools/call",
        params: {
          name: "list_alert_history",
          arguments: { limit: 10 },
        },
      },
      data,
    );

    expect(assessment.result.content[0]?.text).not.toContain(privateValue);
    expect(alerts.result.content[0]?.text).not.toContain(privateValue);
  });

  it("rejects oversized bodies before parsing and caps tool limits", async () => {
    const oversized = await handleMcpRequest(
      mcpRequest("x".repeat(MCP_MAX_REQUEST_BYTES + 1)),
      environment(),
      { data: dataSource() },
    );
    const excessiveLimit = await call({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "list_alert_history",
        arguments: { limit: 51 },
      },
    });

    expect(oversized.status).toBe(413);
    expect(excessiveLimit.result.isError).toBe(true);
  });

  it("turns oversized tool output into a bounded error result", async () => {
    const data = dataSource({
      listDomains: vi.fn().mockResolvedValue(
        Array.from({ length: 50 }, (_, index) => ({
          domain: `${String(index)}${"a".repeat(510)}.invalid`,
          addedAt: "x".repeat(MCP_MAX_RESPONSE_BYTES),
        })),
      ),
    });
    const response = await handleMcpRequest(
      mcpRequest({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "list_domains", arguments: { limit: 50 } },
      }),
      environment(),
      { data },
    );

    expect(response.status).toBe(200);
    expect(Number(response.headers.get("content-length"))).toBeLessThanOrEqual(
      MCP_MAX_RESPONSE_BYTES,
    );
    const body = (await response.json()) as { result: { isError: boolean } };
    expect(body.result.isError).toBe(true);
  });

  it("rejects unsupported protocol versions, media types, paths, and malformed JSON", async () => {
    const version = await handleMcpRequest(
      mcpRequest(initialize(), {
        protocolVersion: "2099-01-01",
      }),
      environment(),
      { data: dataSource() },
    );
    const mediaType = await handleMcpRequest(
      new Request("https://mcp.example.invalid/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" },
        body: "{}",
      }),
      environment(),
      { data: dataSource() },
    );
    const path = await handleMcpRequest(
      new Request("https://mcp.example.invalid/other", {
        method: "POST",
        headers: requestHeaders(),
        body: JSON.stringify(initialize()),
      }),
      environment(),
      { data: dataSource() },
    );
    const malformed = await handleMcpRequest(mcpRequest("{"), environment(), {
      data: dataSource(),
    });

    expect(version.status).toBe(400);
    expect(mediaType.status).toBe(415);
    expect(path.status).toBe(404);
    expect(malformed.status).toBe(400);
  });

  it("accepts initialized notifications without creating server-side session state", async () => {
    const response = await handleMcpRequest(
      mcpRequest({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
      environment(),
      { data: dataSource() },
    );

    expect(response.status).toBe(202);
    await expect(response.text()).resolves.toBe("");
  });
});

function environment() {
  return { MCP_AUTH_TOKEN: TOKEN, DEFAULT_TENANT_ID: TENANT };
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

function requestHeaders() {
  return {
    authorization: `Bearer ${TOKEN}`,
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
}

function mcpRequest(
  body: unknown,
  options: {
    authorization?: string | undefined;
    protocolVersion?: string;
  } = {},
) {
  const headers: Record<string, string> = requestHeaders();
  if (Object.hasOwn(options, "authorization")) {
    if (options.authorization === undefined) delete headers.authorization;
    else headers.authorization = options.authorization;
  }
  if (options.protocolVersion !== undefined)
    headers["mcp-protocol-version"] = options.protocolVersion;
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
  };
  readonly error: { readonly code: number };
}

async function call(message: unknown, data = dataSource()): Promise<RpcTestBody> {
  const response = await handleMcpRequest(mcpRequest(message), environment(), { data });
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
