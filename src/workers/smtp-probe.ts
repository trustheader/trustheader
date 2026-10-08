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
  pruneExpiredProbeSecurityState,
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

  /**
   * Retained only to drain schedule rows persisted by earlier versions. Do not reschedule here:
   * every wake renews the container's activity timeout, so a recurring schedule keeps it running
   * forever. Do not delete it either: alarm() skips rows whose callback is missing without removing
   * them, which loops the alarm.
   */
  async pruneExpiredSecurityState(): Promise<void> {
    await pruneExpiredProbeSecurityState(this.ctx.storage);
  }

  override async fetch(request: Request): Promise<Response> {
    // Nonce and rate state only grows when requests arrive, so prune it here rather than on a timer.
    this.ctx.waitUntil(
      pruneExpiredProbeSecurityState(this.ctx.storage).catch((error: unknown) => {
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
    if (!response.ok) throw new Error("SMTP probe container rejected the request");
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > 64 * 1024) {
      throw new Error("SMTP probe container response exceeds the maximum size");
    }
    const body = new Uint8Array(await response.arrayBuffer());
    if (body.byteLength > 64 * 1024)
      throw new Error("SMTP probe container response exceeds the maximum size");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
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
