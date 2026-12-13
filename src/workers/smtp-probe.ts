import { WorkerEntrypoint } from "cloudflare:workers";
import { Container } from "@cloudflare/containers";
import { type OtlpExportEnvironment, observeDirectOtlp } from "../observability";
import type { SecretStoreBinding } from "../security/access";
import { createOperationContext } from "../shared/logging";
import { createResolver } from "../shared/resolver";
import { verifySignedProbeRequest } from "../smtp-probe/auth";
import {
  createDurableProbeAdmission,
  handleSmtpProbeRequest,
  type SmtpProbeContainerInvocation,
} from "../smtp-probe/gateway";

interface SmtpProbeWorkerEnvironment extends OtlpExportEnvironment {
  readonly DB: D1Database;
  readonly DNS_RESOLVER_PRIMARY: string;
  readonly DNS_RESOLVER_SECONDARY: string;
  readonly SMTP_PROBE_VERIFYING_IDENTITIES_STORE: SecretStoreBinding;
  readonly SMTP_PROBE_CONTAINER: DurableObjectNamespace<SmtpProbeContainer>;
}

const SINGLETON_NAME = "smtp-probe-v1";
const CONTAINER_PORT = 8080;
const MAX_CONTAINER_RESPONSE_BYTES = 64 * 1024;
const PRUNE_INTERVAL_MS = 30_000;
const DEFAULT_PRUNE_PAGE_SIZE = 128;
const DEFAULT_PRUNE_MAX_PAGES_PER_PREFIX = 2;

export async function readBoundedContainerJson(
  response: Response,
  maximumBytes = MAX_CONTAINER_RESPONSE_BYTES,
): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximumBytes) {
    await response.body?.cancel();
    throw new Error("SMTP probe container response exceeds the maximum size");
  }
  if (response.body === null) {
    return JSON.parse("");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel();
        throw new Error("SMTP probe container response exceeds the maximum size");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
}

export async function pruneBoundedProbeSecurityState(
  storage: DurableObjectStorage,
  options: {
    readonly now?: number;
    readonly maxPagesPerPrefix?: number;
    readonly pageSize?: number;
    readonly cursors?: { nonce?: string | undefined; rate?: string | undefined };
  } = {},
): Promise<void> {
  const cutoff = options.now ?? Date.now();
  const maxPages = options.maxPagesPerPrefix ?? DEFAULT_PRUNE_MAX_PAGES_PER_PREFIX;
  const pageSize = options.pageSize ?? DEFAULT_PRUNE_PAGE_SIZE;
  const nextNonceCursor = await pruneStoredPrefixBounded<number>(
    storage,
    "nonce:",
    (expiresAt) => typeof expiresAt === "number" && expiresAt <= cutoff,
    pageSize,
    maxPages,
    options.cursors?.nonce,
  );
  const nextRateCursor = await pruneStoredPrefixBounded<{ expiresAt: number }>(
    storage,
    "rate:",
    (value) => typeof value?.expiresAt === "number" && value.expiresAt <= cutoff,
    pageSize,
    maxPages,
    options.cursors?.rate,
  );
  if (options.cursors !== undefined) {
    options.cursors.nonce = nextNonceCursor;
    options.cursors.rate = nextRateCursor;
  }
}

async function pruneStoredPrefixBounded<T>(
  storage: DurableObjectStorage,
  prefix: string,
  expired: (value: T) => boolean,
  pageSize: number,
  maxPages: number,
  initialStartAfter: string | undefined,
): Promise<string | undefined> {
  let startAfter = initialStartAfter;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = await storage.list<T>({
      prefix,
      limit: pageSize,
      ...(startAfter === undefined ? {} : { startAfter }),
    });
    const entries = [...page];
    const expiredKeys = entries.filter(([, value]) => expired(value)).map(([key]) => key);
    for (let offset = 0; offset < expiredKeys.length; offset += 128) {
      await storage.delete(expiredKeys.slice(offset, offset + 128));
    }
    if (entries.length < pageSize) return undefined;
    const lastKey = entries.at(-1)?.[0];
    if (lastKey === undefined) return undefined;
    startAfter = lastKey;
  }
  return startAfter;
}

/** Route-less service-binding entrypoint. All useful work remains inside the singleton DO. */
export default class SmtpProbeEntrypoint extends WorkerEntrypoint<SmtpProbeWorkerEnvironment> {
  fetch(request: Request): Promise<Response> {
    const operation = createOperationContext(request.headers.get("x-correlation-id") ?? undefined);
    return observeDirectOtlp(
      {
        worker: "smtp_probe",
        operation: "fetch",
        correlationId: operation.correlationId,
        httpMethod: request.method,
        environment: this.env,
        context: this.ctx,
      },
      () => this.env.SMTP_PROBE_CONTAINER.getByName(SINGLETON_NAME).fetch(request),
    );
  }
}

export class SmtpProbeContainer extends Container<SmtpProbeWorkerEnvironment> {
  defaultPort = CONTAINER_PORT;
  sleepAfter = "5m";
  enableInternet = true;
  private readonly admission = createDurableProbeAdmission(this.ctx.storage);
  private lastPrunedAt = 0;
  private readonly pruneCursors: { nonce?: string | undefined; rate?: string | undefined } = {};

  /**
   * Retained only to drain schedule rows persisted by earlier versions. Do not reschedule here:
   * every wake renews the container's activity timeout, so a recurring schedule keeps it running
   * forever. Do not delete it either: alarm() skips rows whose callback is missing without removing
   * them, which loops the alarm.
   */
  async pruneExpiredSecurityState(): Promise<void> {
    await pruneBoundedProbeSecurityState(this.ctx.storage, { cursors: this.pruneCursors });
  }

  override async fetch(request: Request): Promise<Response> {
    // Nonce and rate state only grows when requests arrive, so prune bounded slices on an interval.
    const now = Date.now();
    if (now - this.lastPrunedAt >= PRUNE_INTERVAL_MS) {
      this.lastPrunedAt = now;
      this.ctx.waitUntil(
        pruneBoundedProbeSecurityState(this.ctx.storage, {
          now,
          cursors: this.pruneCursors,
        }).catch((error: unknown) => {
          console.error(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              level: "error",
              event: "smtp-probe-prune-failed",
              worker: "smtp_probe",
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }),
      );
    }
    return this.handleProbe(request);
  }

  private handleProbe(request: Request): Promise<Response> {
    const resolver = createResolver({
      primaryEndpoint: this.env.DNS_RESOLVER_PRIMARY,
      secondaryEndpoint: this.env.DNS_RESOLVER_SECONDARY,
    });
    return handleSmtpProbeRequest(request, {
      authenticate: (headers, body) =>
        verifySignedProbeRequest(headers, body, {
          verifyingIdentities: this.env.SMTP_PROBE_VERIFYING_IDENTITIES_STORE,
          reserveNonce: (principal, nonce, expiresAt) =>
            reserveNonce(this.ctx.storage, principal, nonce, expiresAt),
        }),
      isActiveDomain: (tenantId, policyDomain) =>
        isActiveDomain(this.env.DB, tenantId, policyDomain),
      resolver,
      admission: this.admission,
      container: { probe: (input, signal) => this.invokeContainer(input, signal) },
    });
  }

  private async invokeContainer(
    input: SmtpProbeContainerInvocation,
    signal: AbortSignal,
  ): Promise<unknown> {
    const response = await this.containerFetch(
      new Request("http://container.internal/probe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
        signal,
      }),
      CONTAINER_PORT,
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("SMTP probe container rejected the request");
    }
    return readBoundedContainerJson(response, MAX_CONTAINER_RESPONSE_BYTES);
  }
}

async function reserveNonce(
  storage: DurableObjectStorage,
  principal: string,
  nonce: string,
  expiresAt: number,
): Promise<boolean> {
  const key = `nonce:${principal}:${nonce}`;
  return storage.transaction(async (transaction) => {
    const existing = await transaction.get<number>(key);
    if (existing !== undefined && existing > Date.now()) return false;
    await transaction.put(key, expiresAt);
    return true;
  });
}

async function isActiveDomain(
  database: D1Database,
  tenantId: string,
  policyDomain: string,
): Promise<boolean> {
  const row = await database
    .prepare(
      `SELECT 1 AS active
       FROM monitored_domain
       WHERE tenant_id = ? AND domain = ? AND is_active = 1
       LIMIT 1`,
    )
    .bind(tenantId, policyDomain)
    .first<{ active: number }>();
  return row?.active === 1;
}
