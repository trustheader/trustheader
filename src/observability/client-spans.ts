import { AsyncLocalStorage } from "node:async_hooks";

import { installOutboundFetch, untracedFetch } from "../shared/fetcher";
import { SEMCONV_ATTRIBUTES } from "./semconv.generated";

/**
 * Request-scoped CLIENT spans for the direct OTLP exporter.
 *
 * Cloudflare's native Workers trace export drew service-graph edges to D1, KV,
 * Durable Object storage and outbound hosts. The native export cannot carry
 * resource attributes, so the Workers export in code instead and this module
 * records the same edges as CLIENT spans with `service.peer.name`.
 *
 * D1, KV and Durable Object spans keep the Worker binding name in the span
 * name and deliberately omit `db.namespace`: trace service-graph generators
 * (Tempo and the OpenTelemetry Collector `servicegraph` connector) read
 * `db.namespace` ahead of `db.system.name` and do not consult
 * `service.peer.name` on database spans, which renamed server nodes to the
 * binding (`DB`, `CACHE`, `TENANT_COORDINATOR`) after migrating off deprecated
 * `peer.service`.
 *
 * Like the exporter, nothing here is shared across requests. A tracer lives for
 * one `observeDirectOtlp` call; the environment wrapper holds it by closure and
 * outbound `fetch` finds it through AsyncLocalStorage, never a module global.
 */
export const MAX_CLIENT_SPANS_PER_REQUEST = 100;

export const PEER_D1 = "cloudflare-d1";
export const PEER_KV = "cloudflare-kv";
export const PEER_DURABLE_OBJECT = "cloudflare-durable-object-sql";

export const PEER_EXTERNAL = "external-https";

/**
 * Fixed third-party hosts the Workers call. Only these are exported as
 * `server.address` and `service.peer.name`. Any other host (an MTA-STS policy
 * host, an RDAP server picked from the bootstrap, a customer URL) can name a
 * monitored domain, so it is reported as one closed peer with no address.
 */
export const KNOWN_OUTBOUND_HOSTS: ReadonlySet<string> = new Set([
  "api.botframework.com",
  "api.certspotter.com",
  "api.cloudflare.com",
  "check.spamhaus.org",
  "data.iana.org",
  "dns.google",
  "iptoasn.com",
  "login.botframework.com",
  "login.microsoftonline.com",
  "publicsuffix.org",
  "spamcheck.postmarkapp.com",
]);

export type SpanAttributeValue = string | number | boolean;

export interface ClientSpanRecord {
  readonly spanId: string;
  readonly name: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: Readonly<Record<string, SpanAttributeValue>>;
  readonly error?: string;
}

export interface ClientSpanOutcome {
  readonly attributes?: Readonly<Record<string, SpanAttributeValue>>;
  readonly error?: string;
}

export interface RequestTraceSnapshot {
  readonly traceId: string;
  readonly rootSpanId: string;
  readonly clientSpans: readonly ClientSpanRecord[];
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class RequestTracer {
  readonly traceId: string;
  readonly rootSpanId: string;
  readonly #spans: ClientSpanRecord[] = [];
  readonly #randomBytes: (length: number) => Uint8Array;
  readonly #now: () => number;

  constructor(randomBytes: (length: number) => Uint8Array, now: () => number = Date.now) {
    this.#randomBytes = randomBytes;
    this.#now = now;
    this.traceId = hex(randomBytes(16));
    this.rootSpanId = hex(randomBytes(8));
  }

  snapshot(): RequestTraceSnapshot {
    return {
      traceId: this.traceId,
      rootSpanId: this.rootSpanId,
      clientSpans: [...this.#spans],
    };
  }

  /** Runs `work` as a CLIENT span under the request's root span. */
  async client<T>(
    name: string,
    attributes: Readonly<Record<string, SpanAttributeValue>>,
    work: () => Promise<T> | T,
    summarise?: (result: T) => ClientSpanOutcome | undefined,
  ): Promise<T> {
    const startMs = this.#now();
    const spanId = hex(this.#randomBytes(8));
    try {
      const result = await work();
      const outcome = summarise?.(result);
      this.#record({
        spanId,
        name,
        startMs,
        endMs: this.#now(),
        attributes: { ...attributes, ...outcome?.attributes },
        ...(outcome?.error === undefined ? {} : { error: outcome.error }),
      });
      return result;
    } catch (error) {
      this.#record({
        spanId,
        name,
        startMs,
        endMs: this.#now(),
        attributes,
        error: error instanceof Error ? error.name : "error",
      });
      throw error;
    }
  }

  #record(span: ClientSpanRecord): void {
    // Bounded so one chatty request cannot grow without limit; the export path
    // trims further to fit the payload cap.
    if (this.#spans.length < MAX_CLIENT_SPANS_PER_REQUEST) this.#spans.push(span);
  }
}

const storage = new AsyncLocalStorage<RequestTracer>();

export function runWithTracer<T>(tracer: RequestTracer, work: () => T): T {
  return storage.run(tracer, work);
}

export function currentTracer(): RequestTracer | undefined {
  return storage.getStore();
}

function requestUrl(input: Parameters<typeof fetch>[0]): URL | undefined {
  try {
    if (typeof input === "string") return new URL(input);
    if (input instanceof URL) return input;
    return new URL(input.url);
  } catch {
    return undefined;
  }
}

/**
 * Outbound `fetch` for Worker code. Records a CLIENT span when called inside an
 * instrumented request, and is a plain fetch otherwise. The span never carries
 * the path or query, and names the host only when it is in
 * `KNOWN_OUTBOUND_HOSTS`; see there.
 */
const tracedOutboundFetch: typeof fetch = (input, init) => {
  const tracer = currentTracer();
  const url = requestUrl(input);
  if (tracer === undefined || url === undefined) return untracedFetch(input, init);
  const method = (
    init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")
  ).toUpperCase();
  const known = KNOWN_OUTBOUND_HOSTS.has(url.hostname.toLowerCase());
  return tracer.client(
    method,
    {
      [SEMCONV_ATTRIBUTES.httpRequestMethod]: method,
      [SEMCONV_ATTRIBUTES.urlScheme]: url.protocol.replace(":", ""),
      ...(known
        ? {
            [SEMCONV_ATTRIBUTES.serverAddress]: url.hostname.toLowerCase(),
            [SEMCONV_ATTRIBUTES.serverPort]:
              url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port),
            [SEMCONV_ATTRIBUTES.servicePeerName]: url.hostname.toLowerCase(),
          }
        : { [SEMCONV_ATTRIBUTES.servicePeerName]: PEER_EXTERNAL }),
    },
    () => untracedFetch(input, init),
    (response) => ({
      attributes: { [SEMCONV_ATTRIBUTES.httpResponseStatusCode]: response.status },
      ...(response.status >= 500 ? { error: String(response.status) } : {}),
    }),
  );
};

installOutboundFetch(tracedOutboundFetch);

type Unknown = Record<string, unknown>;

function hasFunctions(value: Unknown, names: readonly string[]): boolean {
  return names.every((name) => typeof value[name] === "function");
}

function bindIfFunction(target: object, property: string | symbol): unknown {
  const value: unknown = Reflect.get(target, property, target);
  return typeof value === "function" ? value.bind(target) : value;
}

function sqlVerb(sql: string): string {
  return /^\s*([A-Za-z]+)/u.exec(sql)?.[1]?.toUpperCase() ?? "QUERY";
}

const originalStatements = new WeakMap<object, object>();

function instrumentD1(database: Unknown, name: string, tracer: RequestTracer): unknown {
  const spanned = <T>(label: string, operation: string, work: () => Promise<T>): Promise<T> =>
    tracer.client(
      `${label} ${name}`,
      {
        [SEMCONV_ATTRIBUTES.servicePeerName]: PEER_D1,
        [SEMCONV_ATTRIBUTES.dbSystemName]: PEER_D1,
        [SEMCONV_ATTRIBUTES.dbOperationName]: operation,
      },
      work,
    );

  const wrapStatement = (statement: object, sql: string): object => {
    const wrapped = new Proxy(statement, {
      get(target, property) {
        if (property === "bind") {
          return (...values: unknown[]) =>
            wrapStatement(
              Reflect.apply(
                Reflect.get(target, "bind", target) as (...v: unknown[]) => object,
                target,
                values,
              ),
              sql,
            );
        }
        if (
          property === "first" ||
          property === "all" ||
          property === "run" ||
          property === "raw"
        ) {
          return (...args: unknown[]) =>
            spanned(sqlVerb(sql), String(property), async () =>
              Reflect.apply(Reflect.get(target, property, target) as () => unknown, target, args),
            );
        }
        return bindIfFunction(target, property);
      },
    });
    originalStatements.set(wrapped, statement);
    return wrapped;
  };

  const unwrap = (statement: unknown): unknown =>
    typeof statement === "object" && statement !== null
      ? (originalStatements.get(statement) ?? statement)
      : statement;

  return new Proxy(database, {
    get(target, property) {
      if (property === "prepare") {
        return (sql: string) =>
          wrapStatement((target.prepare as (s: string) => object).call(target, sql), sql);
      }
      if (property === "batch") {
        return (statements: unknown[]) =>
          spanned("BATCH", "batch", async () =>
            (target.batch as (s: unknown[]) => Promise<unknown>).call(
              target,
              statements.map(unwrap),
            ),
          );
      }
      if (property === "exec") {
        return (sql: string) =>
          spanned(sqlVerb(sql), "exec", async () =>
            (target.exec as (s: string) => Promise<unknown>).call(target, sql),
          );
      }
      if (property === "withSession") {
        return (...args: unknown[]) =>
          instrumentD1(
            Reflect.apply(target.withSession as (...a: unknown[]) => Unknown, target, args),
            name,
            tracer,
          );
      }
      return bindIfFunction(target, property);
    },
  });
}

const KV_METHODS = new Set(["get", "getWithMetadata", "put", "delete", "list"]);

function instrumentKv(namespace: object, name: string, tracer: RequestTracer): unknown {
  return new Proxy(namespace, {
    get(target, property) {
      if (typeof property === "string" && KV_METHODS.has(property)) {
        const method = Reflect.get(target, property, target) as (
          ...a: unknown[]
        ) => Promise<unknown>;
        return (...args: unknown[]) =>
          tracer.client(
            `${property} ${name}`,
            {
              [SEMCONV_ATTRIBUTES.servicePeerName]: PEER_KV,
              [SEMCONV_ATTRIBUTES.dbSystemName]: PEER_KV,
              [SEMCONV_ATTRIBUTES.dbOperationName]: property,
            },
            async () => Reflect.apply(method, target, args),
          );
      }
      return bindIfFunction(target, property);
    },
  });
}

function instrumentStub(stub: object, name: string, tracer: RequestTracer): unknown {
  return new Proxy(stub, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof property === "symbol" || property === "then" || typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]) =>
        tracer.client(
          `${name} ${property}`,
          {
            [SEMCONV_ATTRIBUTES.servicePeerName]: PEER_DURABLE_OBJECT,
            [SEMCONV_ATTRIBUTES.dbSystemName]: PEER_DURABLE_OBJECT,
            [SEMCONV_ATTRIBUTES.rpcSystemName]: "cloudflare-durable-object",
            [SEMCONV_ATTRIBUTES.rpcMethod]: property,
          },
          // Reflect.apply, never value.apply: on an RPC stub `apply` is itself a
          // remote method name, so value.apply(...) calls "<method>.apply".
          async () => Reflect.apply(value as (...a: unknown[]) => unknown, target, args),
        );
    },
  });
}

function instrumentNamespace(namespace: object, name: string, tracer: RequestTracer): unknown {
  return new Proxy(namespace, {
    get(target, property) {
      if (property === "get" || property === "getByName") {
        const method = Reflect.get(target, property, target) as (...a: unknown[]) => object;
        return (...args: unknown[]) =>
          instrumentStub(Reflect.apply(method, target, args), name, tracer);
      }
      if (property === "jurisdiction") {
        const method = Reflect.get(target, property, target) as (...a: unknown[]) => object;
        return (...args: unknown[]) =>
          instrumentNamespace(Reflect.apply(method, target, args), name, tracer);
      }
      return bindIfFunction(target, property);
    },
  });
}

/**
 * The bindings to instrument, by the names `wrangler.jsonc` gives them (a test
 * keeps these in step with it). Kind is chosen by name, never by shape: Secrets
 * Store and service bindings are RPC stubs that answer every property with a
 * callable, so they look like D1, KV or a namespace, and a wrapped Secrets Store
 * binding failed every read (staging Access, 2026-11-29). Anything not named
 * here passes through untouched.
 */
export const D1_BINDINGS: ReadonlySet<string> = new Set(["DB"]);
export const KV_BINDINGS: ReadonlySet<string> = new Set(["CACHE"]);
export const DURABLE_OBJECT_BINDINGS: ReadonlySet<string> = new Set([
  "AUTHENTICATED_API_RATE_LIMITER",
  "CHAT_THREAD_STATE",
  "DURABLE_INBOX",
  "INBOUND_ADMISSION_STATE",
  "INBOUND_EXTRACTION_COUNTER",
  "MTA_STS_PUBLICATION_COORDINATOR",
  "RELEASE_PROOF_STATE",
  "SMTP_PROBE_CONTAINER",
  "TENANT_COORDINATOR",
]);

function instrumentBinding(name: string, value: object, tracer: RequestTracer): unknown {
  const shape = value as Unknown;
  if (D1_BINDINGS.has(name) && hasFunctions(shape, ["prepare", "batch", "exec"])) {
    return instrumentD1(shape, name, tracer);
  }
  if (KV_BINDINGS.has(name) && hasFunctions(shape, ["get", "put", "delete", "list"])) {
    return instrumentKv(value, name, tracer);
  }
  if (DURABLE_OBJECT_BINDINGS.has(name) && hasFunctions(shape, ["idFromName", "get"])) {
    return instrumentNamespace(value, name, tracer);
  }
  return value;
}

/**
 * Returns a view of `environment` whose named D1, KV and Durable Object
 * namespace bindings record CLIENT spans on `tracer`. Other values pass
 * through untouched, and the original environment is never mutated.
 */
export function instrumentEnvironment<E extends object>(environment: E, tracer: RequestTracer): E {
  const cache = new Map<string, { readonly source: object; readonly wrapped: unknown }>();
  return new Proxy(environment, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof property !== "string" || typeof value !== "object" || value === null) {
        return value;
      }
      const cached = cache.get(property);
      if (cached?.source === value) return cached.wrapped;
      const wrapped = instrumentBinding(property, value, tracer);
      cache.set(property, { source: value, wrapped });
      return wrapped;
    },
  });
}
