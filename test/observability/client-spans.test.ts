import { afterEach, describe, expect, it, vi } from "vitest";

import { observeDirectOtlp } from "../../src/observability";
import { readFileSync } from "node:fs";
import path from "node:path";

import { parseJsonc } from "../../scripts/shared/jsonc.mjs";

import {
  D1_BINDINGS,
  DURABLE_OBJECT_BINDINGS,
  instrumentEnvironment,
  KV_BINDINGS,
  MAX_CLIENT_SPANS_PER_REQUEST,
  RequestTracer,
} from "../../src/observability/client-spans";
import { defaultFetch } from "../../src/shared/fetcher";

const ENDPOINT = "https://telemetry.example.invalid/otlp";

interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: string;
  attributes: { key: string; value: { stringValue?: string; intValue?: string } }[];
  status: { code: string; message?: string };
}

function attr(span: Span, key: string): string | undefined {
  const value = span.attributes.find((item) => item.key === key)?.value;
  return value?.stringValue ?? value?.intValue;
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
  const batch = vi.fn(async (statements: { sql?: string }[]) => {
    // The real binding rejects anything that is not one of its own statements.
    for (const item of statements) if (typeof item.sql !== "string") throw new Error("foreign");
    return statements.map(() => ({ success: true }));
  });
  return { prepare: statement, batch, exec: async () => ({ count: 1 }) };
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
      boom: async () => {
        throw new TypeError("nope");
      },
    }),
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
    PLAIN: "value",
  };
  return { exported, fetchMock, context, environment, settle: () => Promise.all(pending) };
}

function tracePayload(exported: { url: string; body: string }[]): Span[] {
  const traces = exported.filter((item) => item.url.endsWith("/v1/traces"));
  expect(traces).toHaveLength(1);
  const payload = JSON.parse(traces[0]?.body ?? "{}");
  return payload.resourceSpans[0].scopeSpans[0].spans as Span[];
}

afterEach(() => {
  vi.unstubAllGlobals();
});

interface WranglerWorker {
  readonly d1_databases?: readonly { readonly binding: string }[];
  readonly kv_namespaces?: readonly { readonly binding: string }[];
  readonly durable_objects?: { readonly bindings?: readonly { readonly name: string }[] };
}

describe("in-code CLIENT spans", () => {
  it("exports D1, KV, Durable Object and fetch CLIENT spans under the SERVER span", async () => {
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
        expect(env.PLAIN).toBe("value");
        await env.DB.prepare("SELECT * FROM domains").bind(1).first();
        await env.DB.batch([env.DB.prepare("INSERT INTO a VALUES (1)")]);
        await env.CACHE.get("key");
        await env.TENANT_COORDINATOR.get(env.TENANT_COORDINATOR.idFromName("t")).enqueueSubject();
        await defaultFetch("https://dns.google/resolve?name=secret-customer.example&type=TXT");
        return new Response("ok");
      },
    );
    await settle();

    const spans = tracePayload(exported);
    const server = spans.find((span) => span.kind === "SPAN_KIND_SERVER");
    expect(server).toBeDefined();
    const clients = spans.filter((span) => span.kind === "SPAN_KIND_CLIENT");
    expect(clients.length).toBeGreaterThanOrEqual(5);
    for (const client of clients) {
      expect(client.parentSpanId).toBe(server?.spanId);
      expect(client.traceId).toBe(server?.traceId);
    }

    const byPeer = (peer: string) =>
      clients.filter((span) => attr(span, "service.peer.name") === peer);
    const d1 = byPeer("cloudflare-d1");
    expect(d1).toHaveLength(2);
    expect(d1[0]?.name).toBe("SELECT DB");
    expect(attr(d1[0] as Span, "db.system.name")).toBe("cloudflare-d1");
    expect(attr(d1[0] as Span, "db.namespace")).toBeUndefined();
    const kv = byPeer("cloudflare-kv");
    expect(kv).toHaveLength(1);
    expect(kv[0]?.name).toBe("get CACHE");
    expect(attr(kv[0] as Span, "db.system.name")).toBe("cloudflare-kv");
    expect(attr(kv[0] as Span, "db.namespace")).toBeUndefined();
    const durableObject = byPeer("cloudflare-durable-object-sql");
    expect(durableObject).toHaveLength(1);
    expect(durableObject[0]?.name).toBe("TENANT_COORDINATOR enqueueSubject");
    expect(attr(durableObject[0] as Span, "db.system.name")).toBe("cloudflare-durable-object-sql");
    expect(attr(durableObject[0] as Span, "db.namespace")).toBeUndefined();
    expect(attr(durableObject[0] as Span, "rpc.system.name")).toBe("cloudflare-durable-object");
    expect(attr(durableObject[0] as Span, "rpc.method")).toBe("enqueueSubject");
    const dns = byPeer("dns.google");
    expect(dns).toHaveLength(1);
    expect(attr(dns[0] as Span, "server.address")).toBe("dns.google");
    expect(attr(dns[0] as Span, "http.response.status_code")).toBe("200");

    const wire = JSON.stringify(spans);
    expect(wire).not.toContain("secret-customer.example");
    expect(wire).not.toContain("SELECT * FROM domains");
  });

  it("never exports a customer-controlled outbound host", async () => {
    const { exported, context, environment, settle } = setup();

    await observeDirectOtlp(
      {
        worker: "processor",
        operation: "queue",
        correlationId: "01K2ABCDEF0123456789ABCDEF",
        environment,
        context,
        exporterOptions: { sample: () => true },
      },
      async () => {
        await defaultFetch("https://mta-sts.secret-customer.example/.well-known/mta-sts.txt");
      },
    );
    await settle();

    const clients = tracePayload(exported).filter((span) => span.kind === "SPAN_KIND_CLIENT");
    expect(clients).toHaveLength(1);
    expect(attr(clients[0] as Span, "service.peer.name")).toBe("external-https");
    expect(attr(clients[0] as Span, "server.address")).toBeUndefined();
    expect(JSON.stringify(clients)).not.toContain("secret-customer");
  });

  it("does not trace the OTLP export call itself", async () => {
    const { exported, fetchMock, context, environment, settle } = setup();

    await observeDirectOtlp(
      {
        worker: "processor",
        operation: "queue",
        correlationId: "01K2ABCDEF0123456789ABCDEF",
        environment,
        context,
        exporterOptions: { sample: () => true },
      },
      async () => {
        await defaultFetch("https://rdap.verisign.com/com/v1/domain/example.com");
      },
    );
    await settle();

    const spans = tracePayload(exported);
    expect(spans.filter((span) => span.kind === "SPAN_KIND_CLIENT")).toHaveLength(1);
    expect(JSON.stringify(spans)).not.toContain("telemetry.example.invalid");
    // Logs, traces and metrics were each posted exactly once, untraced.
    expect(exported.map((item) => item.url).sort()).toEqual([
      `${ENDPOINT}/v1/logs`,
      `${ENDPOINT}/v1/metrics`,
      `${ENDPOINT}/v1/traces`,
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("marks a failing Durable Object call as an error and rethrows", async () => {
    const { exported, context, environment, settle } = setup();

    await expect(
      observeDirectOtlp(
        {
          worker: "app",
          operation: "fetch",
          correlationId: "01K2ABCDEF0123456789ABCDEF",
          environment,
          context,
          exporterOptions: { sample: () => true },
        },
        (env) => (env.TENANT_COORDINATOR.get({}) as unknown as { boom(): Promise<void> }).boom(),
      ),
    ).rejects.toThrow("nope");
    await settle();

    const spans = tracePayload(exported);
    const client = spans.find((span) => span.kind === "SPAN_KIND_CLIENT");
    expect(client?.status).toEqual({ code: "STATUS_CODE_ERROR", message: "TypeError" });
    expect(spans.find((span) => span.kind === "SPAN_KIND_SERVER")?.status.code).toBe(
      "STATUS_CODE_ERROR",
    );
  });

  it("keeps concurrent requests apart and caps spans per request", async () => {
    const { exported, context, environment, settle } = setup();
    const run = (calls: number) =>
      observeDirectOtlp(
        {
          worker: "processor",
          operation: "queue",
          correlationId: crypto.randomUUID(),
          environment,
          context,
          exporterOptions: { sample: () => true },
        },
        async () => {
          for (let index = 0; index < calls; index += 1) {
            await defaultFetch("https://dns.quad9.net/dns-query");
          }
        },
      );

    await Promise.all([run(1), run(MAX_CLIENT_SPANS_PER_REQUEST + 20)]);
    await settle();

    const bodies = exported
      .filter((item) => item.url.endsWith("/v1/traces"))
      .map((item) => JSON.parse(item.body).resourceSpans[0].scopeSpans[0].spans as Span[]);
    expect(bodies).toHaveLength(2);
    const counts = bodies.map((spans) => spans.filter((s) => s.kind === "SPAN_KIND_CLIENT").length);
    expect(counts.sort((a, b) => a - b)).toEqual([1, expect.any(Number)]);
    expect(counts[1]).toBeLessThanOrEqual(MAX_CLIENT_SPANS_PER_REQUEST);
    expect(JSON.stringify(bodies[0]).length).toBeLessThanOrEqual(64 * 1024);
    expect(JSON.stringify(bodies[1]).length).toBeLessThanOrEqual(64 * 1024);
  });

  it("passes Secrets Store and service bindings through untouched", () => {
    // An RPC stub answers every property with a callable, so it looks like any
    // binding shape. A wrapped Secrets Store binding broke Access on staging.
    const rpcStub = new Proxy(
      {},
      { get: (_target, property) => (property === "then" ? undefined : () => "value") },
    );
    const environment = {
      ACCESS_POLICY_AUD_STORE: rpcStub,
      REPORT_AUTH_DNS: rpcStub,
      OTHER: rpcStub,
    };
    const view = instrumentEnvironment(environment, new RequestTracer((n) => new Uint8Array(n)));
    expect(view.ACCESS_POLICY_AUD_STORE).toBe(rpcStub);
    expect(view.REPORT_AUTH_DNS).toBe(rpcStub);
    expect(view.OTHER).toBe(rpcStub);
  });

  it("calls a Durable Object RPC method by name, not through its .apply property", async () => {
    // On an RPC stub every property, `apply` included, is a remote method, so
    // `method.apply(stub, args)` calls a method named "admit.apply" (staging,
    // 2026-11-29). Record the remote paths a call reaches.
    const calls: string[] = [];
    const remote = (path: string): unknown =>
      new Proxy(() => undefined, {
        get: (_target, property) =>
          property === "then"
            ? undefined
            : remote(path === "" ? String(property) : `${path}.${String(property)}`),
        apply: (_target, _this, args) => {
          calls.push(path);
          return Promise.resolve(args[0]);
        },
      });
    const stub = remote("");
    const namespace = { idFromName: (name: string) => name, get: () => stub };
    const view = instrumentEnvironment(
      { TENANT_COORDINATOR: namespace },
      new RequestTracer((n) => new Uint8Array(n)),
    );
    const coordinator = view.TENANT_COORDINATOR.get() as {
      admit: (value: number) => Promise<number>;
    };
    await expect(coordinator.admit(7)).resolves.toBe(7);
    expect(calls).toEqual(["admit"]);
  });

  it("instruments exactly the D1, KV and Durable Object bindings wrangler.jsonc declares", () => {
    const root = path.resolve(import.meta.dirname, "../..");
    const config = parseJsonc(
      readFileSync(path.join(root, "wrangler.jsonc"), "utf8"),
      "wrangler.jsonc",
    ) as { env: Record<string, WranglerWorker> };
    const d1 = new Set<string>();
    const kv = new Set<string>();
    const durableObjects = new Set<string>();
    for (const worker of Object.values(config.env)) {
      for (const binding of worker.d1_databases ?? []) d1.add(binding.binding);
      for (const binding of worker.kv_namespaces ?? []) kv.add(binding.binding);
      for (const binding of worker.durable_objects?.bindings ?? [])
        durableObjects.add(binding.name);
    }
    expect([...D1_BINDINGS].sort()).toEqual([...d1].sort());
    expect([...KV_BINDINGS].sort()).toEqual([...kv].sort());
    expect([...DURABLE_OBJECT_BINDINGS].sort()).toEqual([...durableObjects].sort());
  });

  it("is a plain pass-through when export is not configured", async () => {
    const { fetchMock, context, environment } = setup();
    const { OTLP_EXPORT_ENDPOINT: _endpoint, ...unconfigured } = environment;
    void _endpoint;

    await observeDirectOtlp(
      {
        worker: "public",
        operation: "fetch",
        correlationId: "01K2ABCDEF0123456789ABCDEF",
        environment: unconfigured,
        context,
      },
      async (env) => {
        expect(env).toBe(unconfigured);
        await defaultFetch("https://dns.google/resolve");
      },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
