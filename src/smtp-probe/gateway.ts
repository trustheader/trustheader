import { parseMxRecords, records } from "../assessment/checks/mx/dns";
import {
  isSmtpProbeRequestV1,
  isSmtpProbeResultV1,
  SMTP_PROBE_HTTP_CONTRACT,
  type SmtpProbeRequestV1,
} from "../assessment/prober";
import type { DohJsonMessage, Resolver } from "../shared/resolver";
import type { SmtpProbePrincipal } from "./auth";
import { isPublicSmtpAddress } from "./public-address";

const PROBE_MAXIMUM_SECONDS = 30;
const GATEWAY_TIMEOUT_MILLISECONDS = (PROBE_MAXIMUM_SECONDS + 5) * 1000;
const SECURITY_STATE_LIST_LIMIT = 128;

export interface SmtpProbeContainerInvocation {
  readonly request: SmtpProbeRequestV1;
  readonly pinnedAddress: string;
  readonly maximumSeconds: 30;
}

export interface SmtpProbeAdmission {
  acquire(principal: string, target: string): Promise<(() => void) | null>;
}

export interface SmtpProbeGatewayDependencies {
  readonly authenticate: (headers: Headers, body: Uint8Array) => Promise<SmtpProbePrincipal>;
  readonly isActiveDomain: (tenantId: string, policyDomain: string) => Promise<boolean>;
  readonly resolver: Resolver;
  readonly admission: SmtpProbeAdmission;
  readonly container: {
    probe(input: SmtpProbeContainerInvocation, signal: AbortSignal): Promise<unknown>;
  };
}

export async function handleSmtpProbeRequest(
  incoming: Request,
  dependencies: SmtpProbeGatewayDependencies,
): Promise<Response> {
  if (
    incoming.method !== "POST" ||
    new URL(incoming.url).pathname !== SMTP_PROBE_HTTP_CONTRACT.path
  ) {
    return failure(404, "not-found");
  }
  if (
    incoming.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/json"
  ) {
    return failure(415, "unsupported-media-type");
  }
  let body: Uint8Array;
  try {
    body = await readBoundedRequest(incoming, SMTP_PROBE_HTTP_CONTRACT.maximumRequestBytes);
  } catch {
    return failure(413, "request-too-large");
  }
  let principal: SmtpProbePrincipal;
  try {
    principal = await dependencies.authenticate(incoming.headers, body);
  } catch {
    return failure(401, "authentication-failed");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
  } catch {
    return failure(400, "invalid-request");
  }
  if (!isSmtpProbeRequestV1(parsed)) return failure(400, "invalid-request");
  const request = parsed;
  let owned: boolean;
  try {
    owned = await dependencies.isActiveDomain(principal.tenantId, request.target.policyDomain);
  } catch {
    return failure(503, "authorization-unavailable");
  }
  if (!owned) return failure(403, "target-not-authorized");

  let pinnedAddress: string | null;
  try {
    pinnedAddress = await validateAndPinTarget(dependencies.resolver, request);
  } catch {
    return failure(503, "target-validation-unavailable");
  }
  if (pinnedAddress === null) return failure(403, "target-not-authorized");
  const release = await dependencies.admission.acquire(principal.keyId, request.target.mxHost);
  if (release === null) return failure(429, "probe-limit-exceeded");
  try {
    const result = await withTimeout(
      (signal) =>
        dependencies.container.probe(
          {
            request,
            pinnedAddress,
            maximumSeconds: PROBE_MAXIMUM_SECONDS,
          },
          signal,
        ),
      GATEWAY_TIMEOUT_MILLISECONDS,
    );
    if (
      !isSmtpProbeResultV1(result) ||
      result.requestId !== request.requestId ||
      result.target.policyDomain !== request.target.policyDomain ||
      result.target.mxHost !== request.target.mxHost
    ) {
      return failure(502, "invalid-probe-response");
    }
    return Response.json(result, { status: 200 });
  } catch {
    return failure(502, "probe-unavailable");
  } finally {
    release();
  }
}

async function validateAndPinTarget(
  resolver: Resolver,
  request: SmtpProbeRequestV1,
): Promise<string | null> {
  const mx = await json(resolver, request.target.policyDomain, "MX");
  if (
    mx.Status !== 0 ||
    mx.AD !== true ||
    !parseMxRecords(mx).some((record) => record.host === request.target.mxHost.toLowerCase())
  )
    return null;
  const tlsa = await json(resolver, `_25._tcp.${request.target.mxHost}`, "TLSA");
  if (tlsa.Status !== 0 || tlsa.AD !== true) return null;
  const actual = records(tlsa, 52).map((record) => normalizeTlsa(record.data));
  const requested = request.tlsaRecords.map(
    (record) =>
      `${String(record.usage)} ${String(record.selector)} ${String(record.matchingType)} ${record.associationData.toLowerCase()}`,
  );
  if (actual.some((record) => record === null) || !sameSet(actual as string[], requested))
    return null;

  const addresses: string[] = [];
  for (const [type, code] of [
    ["A", 1],
    ["AAAA", 28],
  ] as const) {
    const response = await json(resolver, request.target.mxHost, type);
    if (response.Status === 3) return null;
    if (response.Status !== 0) throw new Error("SMTP target address resolution failed");
    addresses.push(...records(response, code).map((record) => record.data.trim()));
  }
  if (addresses.length === 0 || addresses.some((address) => !isPublicSmtpAddress(address)))
    return null;
  return addresses[0] ?? null;
}

async function json(
  resolver: Resolver,
  name: string,
  type: "MX" | "TLSA" | "A" | "AAAA",
): Promise<DohJsonMessage> {
  const response = await resolver.query(name, type, { dnssec: true });
  if (response.transport !== "json") throw new Error("JSON DNS response required");
  return response.message;
}

function normalizeTlsa(value: string): string | null {
  const match = /^(\d+)\s+(\d+)\s+(\d+)\s+([0-9a-f]+)$/iu.exec(value.trim());
  return match === null
    ? null
    : `${String(Number(match[1]))} ${String(Number(match[2]))} ${String(Number(match[3]))} ${match[4]?.toLowerCase()}`;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    [...left].sort().every((value, index) => value === [...right].sort()[index])
  );
}

export function createInMemoryProbeAdmission(now: () => number = Date.now): SmtpProbeAdmission {
  const principalStarts = new Map<string, { window: number; count: number }>();
  const targetStarts = new Map<string, { window: number; count: number }>();
  const concurrent = new Map<string, number>();
  let activeWindow: number | undefined;
  return {
    async acquire(principal, target) {
      const window = Math.floor(now() / 60_000);
      if (window !== activeWindow) {
        principalStarts.clear();
        targetStarts.clear();
        activeWindow = window;
      }
      const principalRate = rate(principalStarts, principal, window);
      const targetKey = `${principal}\n${target.toLowerCase()}`;
      const targetRate = rate(targetStarts, targetKey, window);
      const active = concurrent.get(principal) ?? 0;
      if (active >= 4 || principalRate.count >= 60 || targetRate.count >= 6) return null;
      principalRate.count += 1;
      targetRate.count += 1;
      concurrent.set(principal, active + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        concurrent.set(principal, Math.max(0, (concurrent.get(principal) ?? 1) - 1));
      };
    },
  };
}

export async function pruneExpiredProbeSecurityState(
  storage: DurableObjectStorage,
  now: () => number = Date.now,
): Promise<void> {
  const cutoff = now();
  await Promise.all([
    pruneStoredPrefix<number>(storage, "nonce:", (expiresAt) => expiresAt <= cutoff),
    pruneStoredPrefix<{ expiresAt: number }>(
      storage,
      "rate:",
      (value) => value.expiresAt <= cutoff,
    ),
  ]);
}

async function pruneStoredPrefix<T>(
  storage: DurableObjectStorage,
  prefix: string,
  expired: (value: T) => boolean,
): Promise<void> {
  let startAfter: string | undefined;
  while (true) {
    const page = await storage.list<T>({
      prefix,
      limit: SECURITY_STATE_LIST_LIMIT,
      ...(startAfter === undefined ? {} : { startAfter }),
    });
    const entries = [...page];
    const expiredKeys = entries.filter(([, value]) => expired(value)).map(([key]) => key);
    for (let offset = 0; offset < expiredKeys.length; offset += 128) {
      await storage.delete(expiredKeys.slice(offset, offset + 128));
    }
    if (entries.length < SECURITY_STATE_LIST_LIMIT) return;
    const lastKey = entries.at(-1)?.[0];
    if (lastKey === undefined) return;
    startAfter = lastKey;
  }
}

export function createDurableProbeAdmission(
  storage: DurableObjectStorage,
  now: () => number = Date.now,
): SmtpProbeAdmission {
  const concurrent = new Map<string, number>();
  return {
    async acquire(principal, target) {
      const active = concurrent.get(principal) ?? 0;
      if (active >= 4) return null;
      concurrent.set(principal, active + 1);
      const window = Math.floor(now() / 60_000);
      const principalKey = `rate:principal:${principal}`;
      const targetKey = `rate:target:${principal}:${target.toLowerCase()}`;
      let admitted: boolean;
      try {
        admitted = await storage.transaction(async (transaction) => {
          const [principalRate, targetRate] = await Promise.all([
            transaction.get<{ window: number; count: number; expiresAt: number }>(principalKey),
            transaction.get<{ window: number; count: number; expiresAt: number }>(targetKey),
          ]);
          const expiresAt = (window + 1) * 60_000 + 120_000;
          const nextPrincipal =
            principalRate?.window === window ? principalRate : { window, count: 0, expiresAt };
          const nextTarget =
            targetRate?.window === window ? targetRate : { window, count: 0, expiresAt };
          if (nextPrincipal.count >= 60 || nextTarget.count >= 6) return false;
          await transaction.put({
            [principalKey]: { window, count: nextPrincipal.count + 1, expiresAt },
            [targetKey]: { window, count: nextTarget.count + 1, expiresAt },
          });
          return true;
        });
      } catch (error: unknown) {
        concurrent.set(principal, Math.max(0, (concurrent.get(principal) ?? 1) - 1));
        throw error;
      }
      if (!admitted) {
        concurrent.set(principal, Math.max(0, (concurrent.get(principal) ?? 1) - 1));
        return null;
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        concurrent.set(principal, Math.max(0, (concurrent.get(principal) ?? 1) - 1));
      };
    },
  };
}

function rate(map: Map<string, { window: number; count: number }>, key: string, window: number) {
  const existing = map.get(key);
  if (existing !== undefined && existing.window === window) return existing;
  const created = { window, count: 0 };
  map.set(key, created);
  return created;
}

async function readBoundedRequest(request: Request, maximum: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximum) throw new Error("too large");
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maximum) {
      await reader.cancel();
      throw new Error("too large");
    }
    chunks.push(value);
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  milliseconds: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error("SMTP probe timed out");
          controller.abort(error);
          reject(error);
        }, milliseconds);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function failure(status: number, code: string): Response {
  return Response.json({ error: { code } }, { status });
}
