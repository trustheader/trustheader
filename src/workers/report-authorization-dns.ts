import { WorkerEntrypoint } from "cloudflare:workers";

import { createAuthorizationPublisher } from "../dns/authorization-publisher";
import { createD1ReportAuthorizationDnsRepository } from "../dns/report-authorization-repository";
import {
  createReportAuthorizationDnsService,
  type ReportAuthorizationDnsResult,
  type ReportAuthorizationDnsService,
} from "../dns/report-authorization-service";
import { normalizeMonitoredDomain } from "../domains/records";
import { type OtlpExportEnvironment, observeDirectOtlp } from "../observability";
import {
  resolveStoreFirstSecret,
  type SecretSource,
  type SecretStoreBinding,
} from "../security/access";
import { createOperationContext } from "../shared/logging";

interface ReportAuthorizationDnsEnvironment extends OtlpExportEnvironment {
  DB?: D1Database;
  REPORTING_DOMAIN?: string;
  REPORT_AUTH_DNS_TOKEN?: string;
  REPORT_AUTH_ZONE_ID?: string;
  REPORT_AUTH_DNS_TOKEN_STORE?: SecretStoreBinding;
  REPORT_AUTH_ZONE_ID_STORE?: SecretStoreBinding;
}

interface ReportAuthorizationDnsProps {
  readonly tenantId?: string;
}

/**
 * Credential-bearing RPC entrypoint. Cloudflare requires a handler to
 * register a default RPC entrypoint, so fetch fails closed with 404. The
 * Worker has no route, workers.dev address or preview URL; only Workers with
 * the service binding can invoke the useful capability. The binding's static
 * props fix the tenant; callers cannot select one.
 */
export default class ReportAuthorizationDnsEntrypoint extends WorkerEntrypoint<
  ReportAuthorizationDnsEnvironment,
  ReportAuthorizationDnsProps
> {
  async fetch(request: Request): Promise<Response> {
    const operation = createOperationContext(request.headers.get("x-correlation-id") ?? undefined);
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "fetch",
        correlationId: operation.correlationId,
        httpMethod: request.method,
        environment: this.env,
        context: this.ctx,
      },
      () => new Response(null, { status: 404 }),
    );
  }

  async reconcile(policyDomain: string): Promise<ReportAuthorizationDnsResult> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "rpc",
        correlationId: operation.correlationId,
        environment: this.env,
        context: this.ctx,
      },
      async () => {
        try {
          const service = await serviceFor(this.env, this.ctx.props);
          return service === null ? { status: "unavailable" } : service.reconcile(policyDomain);
        } catch {
          return { status: "unavailable" };
        }
      },
    );
  }

  async processDue(): Promise<{ readonly processed: number; readonly unavailable: number }> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "rpc",
        correlationId: operation.correlationId,
        environment: this.env,
        context: this.ctx,
      },
      async () => {
        try {
          const service = await serviceFor(this.env, this.ctx.props);
          return service === null ? { processed: 0, unavailable: 1 } : service.processDue();
        } catch {
          return { processed: 0, unavailable: 1 };
        }
      },
    );
  }
}

async function serviceFor(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
): Promise<ReportAuthorizationDnsService | null> {
  const tenantId = props.tenantId?.trim() ?? "";
  const reportingDomain = normalizeMonitoredDomain(env.REPORTING_DOMAIN ?? "");
  if (tenantId === "" || reportingDomain === null || env.DB === undefined) return null;

  const [apiTokenValue, zoneIdValue] = await Promise.all([
    resolveStoreFirstSecret(env.REPORT_AUTH_DNS_TOKEN_STORE, env.REPORT_AUTH_DNS_TOKEN, {
      secretName: "REPORT_AUTH_DNS_TOKEN",
      validate: nonBlankStoreValue,
    }),
    resolveStoreFirstSecret(env.REPORT_AUTH_ZONE_ID_STORE, env.REPORT_AUTH_ZONE_ID, {
      secretName: "REPORT_AUTH_ZONE_ID",
      validate: nonBlankStoreValue,
    }),
  ]);
  const apiToken = apiTokenValue?.trim() ?? "";
  const zoneId = zoneIdValue?.trim() ?? "";
  if (apiToken === "" || zoneId === "") return null;

  return createReportAuthorizationDnsService({
    tenantId,
    reportingDomain,
    repository: createD1ReportAuthorizationDnsRepository(env.DB),
    publisher: createAuthorizationPublisher({ apiToken, zoneId }),
  });
}

function nonBlankStoreValue(value: string, source: SecretSource): boolean {
  return source === "direct" || value.trim() !== "";
}
