import { createAuditRecorder, createD1AuditStore } from "../audit/recorder";
import { ChatThreadState as ChatThreadStateBase } from "../coordination/chat-thread-state";
import { resolveDefaultTenantId, type TenantDatabase } from "../data/tenant";
import { serveHostedBimiAsset } from "../features/hosted-bimi";
import { createD1HostedBimiRepository } from "../features/hosted-bimi/repository";
import { releaseProofNamespace } from "../ingest/release-proof/state";
import {
  createTlsrptHttpHandler,
  TLSRPT_HTTPS_PATH,
  type TlsrptHttpEnvironment,
} from "../ingest/tlsrpt-http";
import {
  type ChatCallbackDependencies,
  type ChatIdentityCapability,
  type ChatProductCapabilities,
  type ChatThreadStateNamespace,
  createD1ChatIdentityCapability,
  createD1ChatSecurityEventStore,
  createTeamsReplyCapability,
  handleSlackCallback,
  handleTeamsCallback,
} from "../integrations/chat";
import {
  MTA_STS_POLICY_PATH,
  type MtaStsPolicyReadDatabase,
  serveMtaStsPolicy,
} from "../mta-sts/serving";
import { type OtlpExportEnvironment, observeDirectOtlp } from "../observability";
import type { SecretStoreBinding } from "../security/access";
import { createLogger, createOperationContext } from "../shared/logging";

export { ReleaseProofState } from "../ingest/release-proof/state";
export type { ReportType } from "../shared/types";

const logger = createLogger("public");

interface PublicEnvironment extends TlsrptHttpEnvironment, OtlpExportEnvironment {
  readonly DB?: MtaStsPolicyReadDatabase | TenantDatabase;
  readonly HOSTED_ASSETS?: R2Bucket;
  readonly CHAT_THREAD_STATE?: ChatThreadStateNamespace | DurableObjectNamespace;
  readonly CHAT_PRODUCT?: ChatProductCapabilities | Service;
  readonly ACCESS_ADMIN_IDENTITIES_STORE?: SecretStoreBinding;
  readonly SLACK_SIGNING_SECRET_STORE?: SecretStoreBinding;
  readonly TEAMS_BOT_CLIENT_SECRET_STORE?: SecretStoreBinding;
  readonly PUBLIC_HOSTED_ASSET_ORIGIN?: string;
  readonly TEAMS_APP_ID?: string;
  readonly TEAMS_JWT_AUDIENCE?: string;
  readonly MAX_RAW_REPORT_BYTES: string;
  readonly TLSRPT_RATE_LIMITER: RateLimit;
  readonly RELEASE_PROOF_STATE?: DurableObjectNamespace;
}

export async function handlePublicRequest(
  request: Request,
  env?: PublicEnvironment,
  options: { readonly now?: () => Date } = {},
): Promise<Response> {
  void env?.PUBLIC_HOSTED_ASSET_ORIGIN;
  const context = createOperationContext(request.headers.get("x-correlation-id") ?? undefined);
  const url = new URL(request.url);

  if (url.pathname === "/integrations/slack" || url.pathname === "/integrations/teams") {
    return handleChatCallback(request, env, options);
  }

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
      ...(env.DB === undefined || env.RELEASE_PROOF_STATE === undefined
        ? {}
        : {
            releaseProof: {
              database: env.DB as D1Database,
              coordination: releaseProofNamespace(env.RELEASE_PROOF_STATE),
              deploymentRunId: env.OTLP_DEPLOYMENT_RUN_ID,
              queue: env.INGEST_QUEUE as Pick<Queue, "send">,
            },
          }),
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
    const response = await serveMtaStsPolicy(request, database as MtaStsPolicyReadDatabase);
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

async function handleChatCallback(
  request: Request,
  env: PublicEnvironment | undefined,
  options: { readonly now?: () => Date },
): Promise<Response> {
  if (
    env?.DB === undefined ||
    env.CHAT_THREAD_STATE === undefined ||
    env.CHAT_PRODUCT === undefined
  ) {
    return new Response(null, { status: 503 });
  }
  const tenantId = resolveDefaultTenantId(env.DEFAULT_TENANT_ID);
  const database = env.DB as TenantDatabase;
  const identities: ChatIdentityCapability = {
    async resolve(input) {
      const adminIdentities = await readStoredSecret(env.ACCESS_ADMIN_IDENTITIES_STORE);
      const baseIdentities = createD1ChatIdentityCapability(database, {
        ...(adminIdentities === undefined ? {} : { adminIdentities }),
      });
      const identity = await baseIdentities.resolve(input);
      return identity?.tenantId === tenantId ? identity : null;
    },
  };
  const path = new URL(request.url).pathname;
  const teamsAppId = env.TEAMS_APP_ID?.trim();
  const teamsSecretStore = env.TEAMS_BOT_CLIENT_SECRET_STORE;
  const dependencies: ChatCallbackDependencies = {
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(teamsAppId === undefined ? {} : { teamsAppId }),
    ...(env.TEAMS_JWT_AUDIENCE === undefined ? {} : { teamsJwtAudience: env.TEAMS_JWT_AUDIENCE }),
    ...(teamsAppId === undefined || teamsAppId === "" || teamsSecretStore === undefined
      ? {}
      : {
          teamsReplies: createTeamsReplyCapability({
            appId: teamsAppId,
            getClientSecret: () => teamsSecretStore.get(),
          }),
        }),
    identities,
    audit: createAuditRecorder({ tenantId, audit: createD1AuditStore(database) }),
    securityEvents: createD1ChatSecurityEventStore(database),
    threads: env.CHAT_THREAD_STATE as ChatThreadStateNamespace,
    product: env.CHAT_PRODUCT as ChatProductCapabilities,
  };
  if (path === "/integrations/slack") {
    let slackSigningSecret: string | undefined;
    try {
      slackSigningSecret = await readStoredSecret(env.SLACK_SIGNING_SECRET_STORE);
    } catch {
      return new Response(null, { status: 503 });
    }
    return handleSlackCallback(request, {
      ...dependencies,
      ...(slackSigningSecret === undefined ? {} : { slackSigningSecret }),
    });
  }
  return handleTeamsCallback(request, dependencies);
}

async function readStoredSecret(
  binding: SecretStoreBinding | undefined,
): Promise<string | undefined> {
  return binding?.get();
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
      (tracedEnv) => handlePublicRequest(request, tracedEnv),
    );
  },
} satisfies ExportedHandler<Cloudflare.PublicEnv>;
