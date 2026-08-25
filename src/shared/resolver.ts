import { defaultFetch } from "./fetcher";
/**
 * DNS-over-HTTPS resolver shared by every assessment check. Requests are
 * coalesced before they enter the bounded pool, so a full assessment cannot
 * consume the Worker's six available I/O connections with DNS alone.
 */
export type RecordType =
  | "A"
  | "AAAA"
  | "CNAME"
  | "MX"
  | "TXT"
  | "NS"
  | "PTR"
  | "SOA"
  | "SRV"
  | "CAA"
  | "DS"
  | "DNSKEY"
  | "RRSIG"
  | "NSEC"
  | "NSEC3"
  | "NSEC3PARAM"
  | "SPF"
  | "TLSA";

export interface ResolveOpts {
  dnssec?: boolean;
  checkingDisabled?: boolean;
  resolver?: "primary" | "secondary";
  transport?: "json" | "wire";
}

export interface DohJsonQuestion {
  name: string;
  type: number;
}

export interface DohJsonRecord {
  name: string;
  type: number;
  TTL: number;
  data: string;
}

/** The standard JSON representation returned by JSON DoH endpoints. */
export interface DohJsonMessage {
  Status: number;
  TC?: boolean;
  RD?: boolean;
  RA?: boolean;
  AD?: boolean;
  CD?: boolean;
  Question?: DohJsonQuestion[];
  Answer?: DohJsonRecord[];
  Authority?: DohJsonRecord[];
  Additional?: DohJsonRecord[];
  Comment?: string;
}

export type DnsResponse =
  | {
      transport: "json";
      resolver: "primary" | "secondary";
      message: DohJsonMessage;
    }
  | {
      transport: "wire";
      resolver: "primary" | "secondary";
      message: ArrayBuffer;
    };

export interface Resolver {
  query(name: string, type: RecordType, opts?: ResolveOpts): Promise<DnsResponse>;
}

export interface ResolverConfig {
  primaryEndpoint: string;
  secondaryEndpoint: string;
  allowInsecureLoopback?: boolean;
  concurrency?: number;
  timeoutMs?: number;
  retries?: number;
  fetch?: typeof fetch;
}

export class ResolverConfigurationError extends Error {
  constructor() {
    super("DNS resolver configuration is invalid");
    this.name = "ResolverConfigurationError";
  }
}

export class DnsResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DnsResolutionError";
  }
}

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_RETRIES = 1;
const MAX_RETRIES = 3;
const MAX_RESPONSE_BYTES = 1_048_576;

const recordTypeCodes: Readonly<Record<RecordType, number>> = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  DS: 43,
  RRSIG: 46,
  NSEC: 47,
  NSEC3: 50,
  DNSKEY: 48,
  NSEC3PARAM: 51,
  SPF: 99,
  TLSA: 52,
  CAA: 257,
};

interface NormalizedOpts {
  dnssec: boolean;
  checkingDisabled: boolean;
  resolver: "primary" | "secondary";
  transport: "json" | "wire";
}

class RetryableHttpError extends DnsResolutionError {
  constructor(readonly status: number) {
    super(`DNS resolver returned retryable HTTP status ${String(status)}`);
    this.name = "RetryableHttpError";
  }
}

class NonRetryableHttpError extends DnsResolutionError {
  constructor(status: number) {
    super(`DNS resolver returned HTTP status ${String(status)}`);
    this.name = "NonRetryableHttpError";
  }
}

class DnsTimeoutError extends DnsResolutionError {
  constructor() {
    super("DNS resolver request timed out");
    this.name = "DnsTimeoutError";
  }
}

class ConcurrencyPool {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly limit: number) {}

  run<T>(operation: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.waiting.push(() => {
        this.active += 1;
        void Promise.resolve()
          .then(operation)
          .then(
            (result) => {
              resolve(result);
              this.complete();
            },
            (error: unknown) => {
              reject(error instanceof Error ? error : new Error("DNS resolver request failed"));
              this.complete();
            },
          );
      });
      this.drain();
    });
  }

  private complete(): void {
    this.active -= 1;
    this.drain();
  }

  private drain(): void {
    while (this.active < this.limit) {
      const next = this.waiting.shift();
      if (next === undefined) {
        return;
      }
      next();
    }
  }
}

/**
 * A resolver instance has only request-local mutable state. It deliberately
 * does not cache completed answers; the cache layer owns that policy.
 */
export class DohResolver implements Resolver {
  private readonly primaryEndpoint: URL;
  private readonly secondaryEndpoint: URL;
  private readonly fetcher: typeof fetch;
  private readonly pool: ConcurrencyPool;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly inFlight = new Map<string, Promise<DnsResponse>>();

  constructor(config: ResolverConfig) {
    this.primaryEndpoint = endpointFromConfig(
      config.primaryEndpoint,
      config.allowInsecureLoopback === true,
    );
    this.secondaryEndpoint = endpointFromConfig(
      config.secondaryEndpoint,
      config.allowInsecureLoopback === true,
    );
    this.pool = new ConcurrencyPool(integerConfig(config.concurrency, DEFAULT_CONCURRENCY, 1, 6));
    this.timeoutMs = integerConfig(
      config.timeoutMs,
      DEFAULT_TIMEOUT_MS,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    this.retries = integerConfig(config.retries, DEFAULT_RETRIES, 0, MAX_RETRIES);
    this.fetcher = config.fetch ?? defaultFetch;
  }

  query(name: string, type: RecordType, opts: ResolveOpts = {}): Promise<DnsResponse> {
    let normalizedName: string;
    let normalizedOpts: NormalizedOpts;
    try {
      normalizedName = normalizeName(name);
      normalizedOpts = normalizeOpts(opts);
    } catch (error: unknown) {
      return Promise.reject(
        error instanceof Error ? error : new DnsResolutionError("DNS query validation failed"),
      );
    }
    const key = [
      normalizedName,
      type,
      normalizedOpts.transport,
      normalizedOpts.resolver,
      normalizedOpts.dnssec ? "do=1" : "do=0",
      normalizedOpts.checkingDisabled ? "cd=1" : "cd=0",
    ].join("|");
    const current = this.inFlight.get(key);
    if (current !== undefined) {
      return current;
    }

    const request = this.pool.run(() =>
      this.requestWithRetries(normalizedName, type, normalizedOpts),
    );
    this.inFlight.set(key, request);
    void request.then(
      () => {
        this.inFlight.delete(key);
      },
      () => {
        this.inFlight.delete(key);
      },
    );
    return request;
  }

  private async requestWithRetries(
    name: string,
    type: RecordType,
    opts: NormalizedOpts,
  ): Promise<DnsResponse> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      try {
        return await this.requestOnce(name, type, opts);
      } catch (error: unknown) {
        lastError = error;
        if (attempt === this.retries || !isRetryable(error)) {
          throw error;
        }
      }
    }
    throw lastError;
  }

  private async requestOnce(
    name: string,
    type: RecordType,
    opts: NormalizedOpts,
  ): Promise<DnsResponse> {
    const endpoint = opts.resolver === "primary" ? this.primaryEndpoint : this.secondaryEndpoint;
    return this.withTimeout(async (signal) => {
      let response: Response;
      if (opts.transport === "json") {
        const url = new URL(endpoint);
        url.searchParams.set("name", name === "" ? "." : name);
        url.searchParams.set("type", type);
        url.searchParams.set("do", opts.dnssec ? "1" : "0");
        url.searchParams.set("cd", opts.checkingDisabled ? "1" : "0");
        response = await this.fetcher(url, {
          method: "GET",
          headers: { Accept: "application/dns-json" },
          signal,
        });
      } else {
        response = await this.fetcher(wireEndpoint(endpoint), {
          method: "POST",
          headers: {
            Accept: "application/dns-message",
            "Content-Type": "application/dns-message",
          },
          body: buildWireQuery(name, type, opts),
          signal,
        });
      }

      if (!response.ok) {
        if (response.status === 408 || response.status === 429 || response.status >= 500) {
          throw new RetryableHttpError(response.status);
        }
        throw new NonRetryableHttpError(response.status);
      }

      if (opts.transport === "wire") {
        return {
          transport: "wire",
          resolver: opts.resolver,
          message: await readResponseBytes(response),
        };
      }

      return {
        transport: "json",
        resolver: opts.resolver,
        message: parseDohJson(new TextDecoder().decode(await readResponseBytes(response))),
      };
    });
  }

  private async withTimeout<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new DnsTimeoutError());
      }, this.timeoutMs);
    });
    try {
      return await Promise.race([operation(controller.signal), timeout]);
    } catch (error: unknown) {
      if (controller.signal.aborted) {
        throw new DnsTimeoutError();
      }
      throw error;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}

export function createResolver(config: ResolverConfig): Resolver {
  return new DohResolver(config);
}

function endpointFromConfig(value: string, allowInsecureLoopback: boolean): URL {
  try {
    const endpoint = new URL(value);
    const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
    const permittedProtocol =
      endpoint.protocol === "https:" ||
      (allowInsecureLoopback && endpoint.protocol === "http:" && isLoopback);
    if (
      !permittedProtocol ||
      endpoint.hostname === "" ||
      endpoint.username !== "" ||
      endpoint.password !== "" ||
      endpoint.hash !== ""
    ) {
      throw new Error();
    }
    return endpoint;
  } catch {
    throw new ResolverConfigurationError();
  }
}

function wireEndpoint(endpoint: URL): URL {
  if (endpoint.hostname !== "dns.google" || endpoint.pathname !== "/resolve") {
    return endpoint;
  }
  const wire = new URL(endpoint);
  wire.pathname = "/dns-query";
  for (const parameter of ["name", "type", "do", "cd"]) {
    wire.searchParams.delete(parameter);
  }
  return wire;
}

function integerConfig(
  value: number | undefined,
  defaultValue: number,
  minimum: number,
  maximum: number,
): number {
  const selected = value ?? defaultValue;
  if (!Number.isSafeInteger(selected) || selected < minimum || selected > maximum) {
    throw new ResolverConfigurationError();
  }
  return selected;
}

function normalizeName(value: string): string {
  const trimmed = value.trim();
  if (trimmed !== value) {
    throw new DnsResolutionError("DNS name is invalid");
  }
  const withoutRoot = trimmed === "." ? "" : trimmed.replace(/\.$/, "");
  if (withoutRoot.length > 253 || withoutRoot.includes("..")) {
    throw new DnsResolutionError("DNS name is invalid");
  }
  const labels = withoutRoot === "" ? [] : withoutRoot.split(".");
  for (const label of labels) {
    if (label.length === 0 || label.length > 63 || !/^[\x21-\x2d\x2f-\x7e]+$/.test(label)) {
      throw new DnsResolutionError("DNS name is invalid");
    }
  }
  return withoutRoot.toLowerCase();
}

function normalizeOpts(opts: ResolveOpts): NormalizedOpts {
  return {
    dnssec: opts.dnssec ?? false,
    checkingDisabled: opts.checkingDisabled ?? false,
    resolver: opts.resolver ?? "primary",
    transport: opts.transport ?? "json",
  };
}

function buildWireQuery(name: string, type: RecordType, opts: NormalizedOpts): ArrayBuffer {
  const nameBytes = encodeDnsName(name);
  const hasDnssec = opts.dnssec;
  const message = new Uint8Array(12 + nameBytes.length + 4 + (hasDnssec ? 11 : 0));
  const view = new DataView(message.buffer);
  view.setUint16(0, 0); // RFC 8484 recommends a constant zero ID.
  view.setUint16(2, 0x0100 | (opts.checkingDisabled ? 0x0010 : 0));
  view.setUint16(4, 1);
  view.setUint16(10, hasDnssec ? 1 : 0);
  message.set(nameBytes, 12);
  const questionOffset = 12 + nameBytes.length;
  view.setUint16(questionOffset, recordTypeCodes[type]);
  view.setUint16(questionOffset + 2, 1);

  if (hasDnssec) {
    const optOffset = questionOffset + 4;
    message[optOffset] = 0;
    view.setUint16(optOffset + 1, 41);
    view.setUint16(optOffset + 3, 1232);
    view.setUint32(optOffset + 5, 0x00008000);
    view.setUint16(optOffset + 9, 0);
  }
  return message.buffer;
}

function encodeDnsName(name: string): Uint8Array {
  if (name === "") {
    return new Uint8Array([0]);
  }
  const labels = name.split(".");
  const output = new Uint8Array(labels.reduce((length, label) => length + label.length + 1, 1));
  let offset = 0;
  for (const label of labels) {
    output[offset] = label.length;
    offset += 1;
    for (let index = 0; index < label.length; index += 1) {
      output[offset] = label.charCodeAt(index);
      offset += 1;
    }
  }
  return output;
}

async function readResponseBytes(response: Response): Promise<ArrayBuffer> {
  const declaredLength = response.headers.get("content-length");
  if (
    declaredLength !== null &&
    /^\d+$/.test(declaredLength) &&
    Number(declaredLength) > MAX_RESPONSE_BYTES
  ) {
    throw new DnsResolutionError("DNS resolver response exceeded size limit");
  }
  if (response.body === null) {
    return new ArrayBuffer(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const result: unknown = await reader.read();
      if (!isRecord(result) || typeof result.done !== "boolean") {
        throw new DnsResolutionError("DNS resolver response could not be read");
      }
      if (result.done) {
        break;
      }
      if (!isUint8Array(result.value)) {
        throw new DnsResolutionError("DNS resolver response could not be read");
      }
      total += result.value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        throw new DnsResolutionError("DNS resolver response exceeded size limit");
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }

  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output.buffer;
}

function parseDohJson(value: string): DohJsonMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new DnsResolutionError("DNS resolver returned invalid JSON");
  }
  if (!isRecord(parsed) || !isNumber(parsed.Status)) {
    throw new DnsResolutionError("DNS resolver returned invalid JSON");
  }

  return {
    Status: parsed.Status,
    ...optionalBoolean(parsed, "TC"),
    ...optionalBoolean(parsed, "RD"),
    ...optionalBoolean(parsed, "RA"),
    ...optionalBoolean(parsed, "AD"),
    ...optionalBoolean(parsed, "CD"),
    ...optionalQuestions(parsed),
    ...optionalRecords(parsed, "Answer"),
    ...optionalRecords(parsed, "Authority"),
    ...optionalRecords(parsed, "Additional"),
    ...optionalString(parsed, "Comment"),
  };
}

function optionalBoolean(
  value: Record<string, unknown>,
  key: "TC" | "RD" | "RA" | "AD" | "CD",
): Partial<Pick<DohJsonMessage, "TC" | "RD" | "RA" | "AD" | "CD">> {
  const field = value[key];
  if (field === undefined) {
    return {};
  }
  if (typeof field !== "boolean") {
    throw new DnsResolutionError("DNS resolver returned invalid JSON");
  }
  return { [key]: field };
}

function optionalQuestions(
  value: Record<string, unknown>,
): Partial<Pick<DohJsonMessage, "Question">> {
  if (value.Question === undefined) {
    return {};
  }
  if (!Array.isArray(value.Question)) {
    throw new DnsResolutionError("DNS resolver returned invalid JSON");
  }
  return { Question: value.Question.map(parseQuestion) };
}

function optionalRecords(
  value: Record<string, unknown>,
  key: "Answer" | "Authority" | "Additional",
): Partial<Pick<DohJsonMessage, "Answer" | "Authority" | "Additional">> {
  const field = value[key];
  if (field === undefined) {
    return {};
  }
  if (!Array.isArray(field)) {
    throw new DnsResolutionError("DNS resolver returned invalid JSON");
  }
  return { [key]: field.map(parseRecord) };
}

function optionalString(
  value: Record<string, unknown>,
  key: "Comment",
): Partial<Pick<DohJsonMessage, "Comment">> {
  const field = value[key];
  if (field === undefined) {
    return {};
  }
  if (typeof field !== "string") {
    throw new DnsResolutionError("DNS resolver returned invalid JSON");
  }
  return { [key]: field };
}

function parseQuestion(value: unknown): DohJsonQuestion {
  if (!isRecord(value) || typeof value.name !== "string" || !isNumber(value.type)) {
    throw new DnsResolutionError("DNS resolver returned invalid JSON");
  }
  return { name: value.name, type: value.type };
}

function parseRecord(value: unknown): DohJsonRecord {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    !isNumber(value.type) ||
    !isNumber(value.TTL) ||
    typeof value.data !== "string"
  ) {
    throw new DnsResolutionError("DNS resolver returned invalid JSON");
  }
  return {
    name: value.name,
    type: value.type,
    TTL: value.TTL,
    data: value.data,
  };
}

function isRetryable(error: unknown): boolean {
  if (error instanceof NonRetryableHttpError) {
    return false;
  }
  if (
    error instanceof DnsResolutionError &&
    !(error instanceof RetryableHttpError) &&
    !(error instanceof DnsTimeoutError)
  ) {
    return false;
  }
  return true;
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUint8Array(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}
