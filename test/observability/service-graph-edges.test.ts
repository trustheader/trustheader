import { afterEach, describe, expect, it, vi } from "vitest";

import { observeDirectOtlp } from "../../src/observability";
import {
  PEER_D1,
  PEER_DURABLE_OBJECT,
  PEER_EXTERNAL,
  PEER_KV,
} from "../../src/observability/client-spans";
import { defaultFetch } from "../../src/shared/fetcher";

const ENDPOINT = "https://telemetry.example.invalid/otlp";

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: string;
  attributes: { key: string; value: { stringValue?: string; intValue?: string } }[];
  status: { code: string; message?: string };
}

interface ResolvedEdge {
  readonly server: string;
  readonly connectionType: "database" | "virtual_node";
}

type EdgeCategory = "d1" | "kv" | "durableObject" | "externalHttps" | "r2";

type EdgeCheckStatus = "ok" | "no-traffic" | "misnamed";

interface CategoryVerdict {
  readonly status: EdgeCheckStatus;
  readonly observedCount: number;
  readonly serverNodes: readonly string[];
}

function attr(span: OtlpSpan, key: string): string | undefined {
  const value = span.attributes.find((item) => item.key === key)?.value;
  return value?.stringValue ?? value?.intValue;
}

/**
 * Mirrors Grafana Tempo's `metrics_generator.processor.service_graphs`
 * (`modules/generator/processor/servicegraphs/servicegraphs.go` and `config.go`).
 *
 * Tempo's `upsertDatabaseRequest` checks `database_name_attributes` in order
 * (`db.namespace`, `db.name`, `db.system`, `db.system.name`) and, once matched,
 * resolves `ServerService` as `peer.service` -> `server.address` ->
 * `network.peer.address` -> matched database attribute, without consulting
 * `service.peer.name`. Non-database client spans fall back to virtual-node
 * `peer_attributes` (including `service.peer.name` as configured on managed
 * Tempo deployments where external HTTPS edges remain intact).
 */
const TEMPO_DATABASE_NAME_ATTRIBUTES = [
  "db.namespace",
  "db.name",
  "db.system",
  "db.system.name",
] as const;

const TEMPO_VIRTUAL_NODE_PEER_ATTRIBUTES = [
  "peer.service",
  "service.peer.name",
  "server.address",
  "db.name",
  "db.system",
  "db.system.name",
] as const;

function resolveTempoEdge(span: OtlpSpan): ResolvedEdge | null {
  if (span.kind !== "SPAN_KIND_CLIENT") return null;

  let matchedDbName: string | undefined;
  for (const key of TEMPO_DATABASE_NAME_ATTRIBUTES) {
    const value = attr(span, key);
    if (value !== undefined && value !== "") {
      matchedDbName = value;
      break;
    }
  }

  if (matchedDbName !== undefined) {
    const peerService = attr(span, "peer.service");
    if (peerService !== undefined && peerService !== "") {
      return { server: peerService, connectionType: "database" };
    }
    const serverAddress = attr(span, "server.address");
    if (serverAddress !== undefined && serverAddress !== "") {
      return { server: serverAddress, connectionType: "database" };
    }
    const networkPeerAddress = attr(span, "network.peer.address");
    if (networkPeerAddress !== undefined && networkPeerAddress !== "") {
      const networkPeerPort = attr(span, "network.peer.port");
      const server =
        networkPeerPort !== undefined && networkPeerPort !== ""
          ? `${networkPeerAddress}:${networkPeerPort}`
          : networkPeerAddress;
      return { server, connectionType: "database" };
    }
    return { server: matchedDbName, connectionType: "database" };
  }

  for (const key of TEMPO_VIRTUAL_NODE_PEER_ATTRIBUTES) {
    const value = attr(span, key);
    if (value !== undefined && value !== "") {
      return { server: value, connectionType: "virtual_node" };
    }
  }
  return null;
}

/**
 * Mirrors OpenTelemetry Collector's `servicegraphconnector`
 * (`connector/servicegraphconnector/connector.go`), where `database_name_attributes`
 * defaults to `["db.name", "db.namespace"]` and immediately assigns `ServerService`
 * without consulting `peer.service` or `server.address`.
 */
const OTEL_DATABASE_NAME_ATTRIBUTES = ["db.name", "db.namespace"] as const;
const OTEL_VIRTUAL_NODE_PEER_ATTRIBUTES = [
  "peer.service.name",
  "peer.service",
  "service.peer.name",
  "db.name",
  "db.namespace",
  "db.system",
  "db.system.name",
] as const;

function resolveOtelCollectorEdge(span: OtlpSpan): ResolvedEdge | null {
  if (span.kind !== "SPAN_KIND_CLIENT") return null;

  for (const key of OTEL_DATABASE_NAME_ATTRIBUTES) {
    const value = attr(span, key);
    if (value !== undefined && value !== "") {
      return { server: value, connectionType: "database" };
    }
  }

  for (const key of OTEL_VIRTUAL_NODE_PEER_ATTRIBUTES) {
    const value = attr(span, key);
    if (value !== undefined && value !== "") {
      return { server: value, connectionType: "virtual_node" };
    }
  }
  return null;
}

function classifyClientSpan(span: OtlpSpan): EdgeCategory | null {
  if (span.kind !== "SPAN_KIND_CLIENT") return null;
  const dbSystem = attr(span, "db.system.name");
  if (dbSystem === PEER_D1) return "d1";
  if (dbSystem === PEER_KV) return "kv";
  if (
    dbSystem === PEER_DURABLE_OBJECT ||
    attr(span, "rpc.system.name") === "cloudflare-durable-object"
  ) {
    return "durableObject";
  }
  if (attr(span, "http.request.method") !== undefined) return "externalHttps";
  if (attr(span, "service.peer.name") === "cloudflare-r2") return "r2";
  return null;
}

/**
 * Evaluates one edge category independently so healthy external HTTPS or R2
 * edges never mask a missing or misnamed storage edge, and zero traffic is
 * reported distinctly (`no-traffic`) from a naming regression (`misnamed`).
 */
function checkCategoryEdges(
  spans: readonly OtlpSpan[],
  category: EdgeCategory,
  expectedServerNodes: ReadonlySet<string>,
  resolver: (span: OtlpSpan) => ResolvedEdge | null,
): CategoryVerdict {
  const matching = spans.filter((span) => classifyClientSpan(span) === category);
  if (matching.length === 0) {
    return { status: "no-traffic", observedCount: 0, serverNodes: [] };
  }

  const resolvedNodes = matching.map((span) => resolver(span)?.server ?? "<unresolved>");
  const uniqueNodes = [...new Set(resolvedNodes)].sort();
  const allExpected = resolvedNodes.every((node) => expectedServerNodes.has(node));
  return {
    status: allExpected ? "ok" : "misnamed",
    observedCount: matching.length,
    serverNodes: uniqueNodes,
  };
}

function fakeD1() {
  const statement = (sql: string) => {
    const self = {
      sql,
      bind: (..._values: unknown[]) => self,
      first: async () => ({ ok: 1 }),
      all: async () => ({ results: [] }),
      run: async () => ({ success: true }),
      raw: async () => [],
    };
    return self;
  };
  return {
    prepare: statement,
    batch: async (statements: unknown[]) => statements.map(() => ({ success: true })),
    exec: async () => ({ count: 1 }),
  };
}

function fakeKv() {
  return {
    get: async (..._args: unknown[]) => "cached",
    getWithMetadata: async () => ({ value: null, metadata: null }),
    put: async () => undefined,
    delete: async () => undefined,
    list: async () => ({ keys: [] }),
  };
}

function fakeNamespace() {
  return {
    idFromName: (name: string) => ({ name }),
    idFromString: (id: string) => ({ id }),
    newUniqueId: () => ({}),
    get: (..._args: unknown[]) => ({
      enqueueSubject: async () => ({ ok: true }),
    }),
  };
}

function fakeR2() {
  return {
    get: async (_key: string) => ({ text: async () => "archived" }),
    put: async () => undefined,
  };
}

function setup() {
  const exported: { url: string; body: string }[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(ENDPOINT)) {
      exported.push({ url, body: String(init?.body) });
      return new Response(null, { status: 200 });
    }
    return new Response("{}", { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const pending: Promise<unknown>[] = [];
  const context = { waitUntil: (promise: Promise<unknown>) => void pending.push(promise) };
  const environment = {
    OTLP_EXPORT_ENDPOINT: ENDPOINT,
    OTLP_EXPORT_AUTHORIZATION: "Bearer test-only-authorization",
    OTLP_DEPLOYMENT_RUN_ID: "123456789.2",
    DB: fakeD1(),
    CACHE: fakeKv(),
    TENANT_COORDINATOR: fakeNamespace(),
    ARCHIVE: fakeR2(),
  };
  return { exported, context, environment, settle: () => Promise.all(pending) };
}

function traceSpans(exported: { url: string; body: string }[]): OtlpSpan[] {
  const traces = exported.filter((item) => item.url.endsWith("/v1/traces"));
  expect(traces).toHaveLength(1);
  const payload = JSON.parse(traces[0]?.body ?? "{}") as {
    resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[];
  };
  return payload.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("service-graph server node naming for D1, KV and Durable Object edges", () => {
  it("names D1, KV and Durable Object nodes after the Cloudflare service, not the binding, under Tempo and OTel Collector rules", async () => {
    const { exported, context, environment, settle } = setup();

    await observeDirectOtlp(
      {
        worker: "processor",
        operation: "fetch",
        correlationId: "01K2ABCDEF0123456789ABCDEF",
        httpMethod: "GET",
        environment,
        context,
        exporterOptions: { sample: () => true },
      },
      async (env) => {
        await env.DB.prepare("SELECT 1").bind(1).first();
        await env.DB.batch([env.DB.prepare("INSERT INTO a VALUES (1)")]);
        await env.CACHE.get("key");
        await env.TENANT_COORDINATOR.get(env.TENANT_COORDINATOR.idFromName("t")).enqueueSubject();
        await env.ARCHIVE.get("raw/example.eml");
        await defaultFetch("https://dns.google/resolve?name=example.invalid&type=TXT");
        await defaultFetch("https://mta-sts.example.invalid/.well-known/mta-sts.txt");
        return new Response("ok");
      },
    );
    await settle();

    const spans = traceSpans(exported);

    for (const resolver of [resolveTempoEdge, resolveOtelCollectorEdge]) {
      // External HTTPS edges are checked separately from database bindings and stay intact.
      expect(
        checkCategoryEdges(
          spans,
          "externalHttps",
          new Set(["dns.google", PEER_EXTERNAL]),
          resolver,
        ),
      ).toEqual({
        status: "ok",
        observedCount: 2,
        serverNodes: ["dns.google", PEER_EXTERNAL],
      });
      // R2 bindings are not wrapped as database spans and are tracked independently.
      expect(checkCategoryEdges(spans, "r2", new Set(["cloudflare-r2"]), resolver)).toEqual({
        status: "no-traffic",
        observedCount: 0,
        serverNodes: [],
      });
      expect({
        d1: checkCategoryEdges(spans, "d1", new Set([PEER_D1]), resolver),
        kv: checkCategoryEdges(spans, "kv", new Set([PEER_KV]), resolver),
        durableObject: checkCategoryEdges(
          spans,
          "durableObject",
          new Set([PEER_DURABLE_OBJECT]),
          resolver,
        ),
      }).toEqual({
        d1: { status: "ok", observedCount: 2, serverNodes: [PEER_D1] },
        kv: { status: "ok", observedCount: 1, serverNodes: [PEER_KV] },
        durableObject: {
          status: "ok",
          observedCount: 1,
          serverNodes: [PEER_DURABLE_OBJECT],
        },
      });
    }

    // Binding names remain visible on the span name for single-trace inspection.
    const clientNames = spans
      .filter((span) => span.kind === "SPAN_KIND_CLIENT")
      .map((span) => span.name);
    expect(clientNames).toContain("SELECT DB");
    expect(clientNames).toContain("BATCH DB");
    expect(clientNames).toContain("get CACHE");
    expect(clientNames).toContain("TENANT_COORDINATOR enqueueSubject");
  });

  it("reports absence of traffic distinctly when only external HTTPS and R2 run", async () => {
    const { exported, context, environment, settle } = setup();

    await observeDirectOtlp(
      {
        worker: "public",
        operation: "fetch",
        correlationId: "01K2ABCDEF0123456789ABCDEF",
        httpMethod: "GET",
        environment,
        context,
        exporterOptions: { sample: () => true },
      },
      async (env) => {
        await env.ARCHIVE.get("raw/example.eml");
        await defaultFetch("https://dns.google/resolve?name=example.invalid&type=TXT");
        await defaultFetch("https://mta-sts.example.invalid/.well-known/mta-sts.txt");
        return new Response("ok");
      },
    );
    await settle();

    const spans = traceSpans(exported);
    const syntheticR2Span: OtlpSpan = {
      traceId: spans[0]?.traceId ?? "0".repeat(32),
      spanId: "1".repeat(16),
      name: "get ARCHIVE",
      kind: "SPAN_KIND_CLIENT",
      attributes: [{ key: "service.peer.name", value: { stringValue: "cloudflare-r2" } }],
      status: { code: "STATUS_CODE_OK" },
    };
    const spansWithR2 = [...spans, syntheticR2Span];

    for (const resolver of [resolveTempoEdge, resolveOtelCollectorEdge]) {
      expect(
        checkCategoryEdges(
          spansWithR2,
          "externalHttps",
          new Set(["dns.google", PEER_EXTERNAL]),
          resolver,
        ),
      ).toEqual({
        status: "ok",
        observedCount: 2,
        serverNodes: ["dns.google", PEER_EXTERNAL],
      });
      expect(checkCategoryEdges(spansWithR2, "r2", new Set(["cloudflare-r2"]), resolver)).toEqual({
        status: "ok",
        observedCount: 1,
        serverNodes: ["cloudflare-r2"],
      });
      // Healthy external HTTPS and R2 edges must not mask missing D1, KV or Durable Object traffic.
      expect(checkCategoryEdges(spansWithR2, "d1", new Set([PEER_D1]), resolver)).toEqual({
        status: "no-traffic",
        observedCount: 0,
        serverNodes: [],
      });
      expect(checkCategoryEdges(spansWithR2, "kv", new Set([PEER_KV]), resolver)).toEqual({
        status: "no-traffic",
        observedCount: 0,
        serverNodes: [],
      });
      expect(
        checkCategoryEdges(spansWithR2, "durableObject", new Set([PEER_DURABLE_OBJECT]), resolver),
      ).toEqual({
        status: "no-traffic",
        observedCount: 0,
        serverNodes: [],
      });
    }
  });

  it("distinguishes a binding-name regression from an absence of traffic", () => {
    const bindingNamedD1Span: OtlpSpan = {
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      name: "SELECT DB",
      kind: "SPAN_KIND_CLIENT",
      attributes: [
        { key: "service.peer.name", value: { stringValue: PEER_D1 } },
        { key: "db.system.name", value: { stringValue: PEER_D1 } },
        { key: "db.namespace", value: { stringValue: "DB" } },
        { key: "db.operation.name", value: { stringValue: "first" } },
      ],
      status: { code: "STATUS_CODE_OK" },
    };

    for (const resolver of [resolveTempoEdge, resolveOtelCollectorEdge]) {
      expect(checkCategoryEdges([], "d1", new Set([PEER_D1]), resolver)).toEqual({
        status: "no-traffic",
        observedCount: 0,
        serverNodes: [],
      });
      expect(checkCategoryEdges([bindingNamedD1Span], "d1", new Set([PEER_D1]), resolver)).toEqual({
        status: "misnamed",
        observedCount: 1,
        serverNodes: ["DB"],
      });
    }
  });
});
