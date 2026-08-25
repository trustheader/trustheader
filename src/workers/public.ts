import { DurableObject } from "cloudflare:workers";
import {
  createTlsrptHttpHandler,
  TLSRPT_HTTPS_PATH,
  type TlsrptHttpEnvironment,
} from "../ingest/tlsrpt-http";
import {
  MTA_STS_POLICY_PATH,
  type MtaStsPolicyReadDatabase,
  serveMtaStsPolicy,
} from "../mta-sts/serving";
import { type OtlpExportEnvironment, observeDirectOtlp } from "../observability";
import { createLogger, createOperationContext } from "../shared/logging";

export type { ReportType } from "../shared/types";

const logger = createLogger("public");

interface PublicEnvironment extends TlsrptHttpEnvironment, OtlpExportEnvironment {
  readonly DB?: MtaStsPolicyReadDatabase;
  readonly HOSTED_ASSETS?: R2Bucket;
  readonly CHAT_THREAD_STATE?: DurableObjectNamespace;
  readonly PUBLIC_HOSTED_ASSET_ORIGIN?: string;
  readonly SLACK_SIGNING_SECRET?: string;
  readonly TEAMS_APP_ID?: string;
  readonly TEAMS_JWT_AUDIENCE?: string;
  readonly MAX_RAW_REPORT_BYTES: string;
  readonly TLSRPT_RATE_LIMITER: RateLimit;
}

export async function handlePublicRequest(
  request: Request,
  env?: PublicEnvironment,
): Promise<Response> {
  // The bucket is provisioned before the hosted-asset route is integrated; it
  // remains deliberately inert rather than serving an incomplete feature.
  void env?.HOSTED_ASSETS;
  void env?.CHAT_THREAD_STATE;
  void env?.PUBLIC_HOSTED_ASSET_ORIGIN;
  void env?.SLACK_SIGNING_SECRET;
  void env?.TEAMS_APP_ID;
  void env?.TEAMS_JWT_AUDIENCE;
  const context = createOperationContext(request.headers.get("x-correlation-id") ?? undefined);
  const url = new URL(request.url);

  if (url.pathname === TLSRPT_HTTPS_PATH) {
    if (env === undefined) {
      return new Response(null, { status: 503 });
    }
    const maximumRawBytes = Number(env.MAX_RAW_REPORT_BYTES);
    if (!Number.isSafeInteger(maximumRawBytes) || maximumRawBytes < 1) {
      return new Response(null, { status: 503 });
    }
    return createTlsrptHttpHandler({
      maximumRawBytes,
      admit: async ({ tenantId, clientAddress }) => {
        if (clientAddress === null || clientAddress.trim().length === 0) {
          return false;
        }
        const result = await env.TLSRPT_RATE_LIMITER.limit({
          key: `${tenantId}:${clientAddress}`,
        });
        return result.success;
      },
    })(request, env);
  }

  if (url.pathname === MTA_STS_POLICY_PATH) {
    const database = env?.DB;
    if (database === undefined) {
      return new Response(null, { status: 503 });
    }
    const response = await serveMtaStsPolicy(request, database);
    logger.info("request-received", context, {
      outcome: response.ok ? "accepted" : "rejected",
      httpStatus: response.status,
    });
    response.headers.set("x-correlation-id", context.correlationId);
    return response;
  }

  logger.info("request-rejected", context, {
    outcome: "rejected",
    httpStatus: 404,
  });
  return new Response("Not found", {
    status: 404,
    headers: { "x-correlation-id": context.correlationId },
  });
}

/**
 * Deploy-safe placeholder for the chat callback state binding. The callback
 * integration replaces this inert export with the durable per-thread model.
 */
export class ChatThreadState extends DurableObject<Cloudflare.PublicEnv> {}

export default {
  fetch(request, env, context): Promise<Response> {
    const operation = createOperationContext(request.headers.get("x-correlation-id") ?? undefined);
    return observeDirectOtlp(
      {
        worker: "public",
        operation: "fetch",
        correlationId: operation.correlationId,
        httpMethod: request.method,
        environment: env,
        context,
      },
      () => handlePublicRequest(request, env),
    );
  },
} satisfies ExportedHandler<Cloudflare.PublicEnv>;
