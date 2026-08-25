import { ChatThreadState as ChatThreadStateBase } from "../coordination/chat-thread-state";
import { serveHostedBimiAsset } from "../features/hosted-bimi";
import { createD1HostedBimiRepository } from "../features/hosted-bimi/repository";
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
  void env?.CHAT_THREAD_STATE;
  void env?.PUBLIC_HOSTED_ASSET_ORIGIN;
  void env?.SLACK_SIGNING_SECRET;
  void env?.TEAMS_APP_ID;
  void env?.TEAMS_JWT_AUDIENCE;
  const context = createOperationContext(request.headers.get("x-correlation-id") ?? undefined);
  const url = new URL(request.url);

  if (url.pathname.startsWith("/bimi/")) {
    if (env?.DB === undefined || env.HOSTED_ASSETS === undefined) {
      return new Response(null, {
        status: 503,
        headers: { "x-correlation-id": context.correlationId },
      });
    }
    const response = await serveHostedBimiAsset({
      request,
      assets: env.HOSTED_ASSETS,
      repository: createD1HostedBimiRepository(env.DB as D1Database),
    });
    if (response !== null) {
      logger.info("request-received", context, {
        outcome: response.ok ? "accepted" : "rejected",
        httpStatus: response.status,
      });
      response.headers.set("x-correlation-id", context.correlationId);
      return response;
    }
  }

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

export class ChatThreadState extends ChatThreadStateBase {}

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
