import {
  createAlertChannelDelivery,
  createAlertChannelTargetStore,
  createAlertChannelTestDelivery,
  createAlertDigestDelivery,
  createD1AlertChannelDatabase,
} from "../alerting/channels";
import { createDurableChatChannelCeiling } from "../alerting/channels/channel-ceiling";
import { createD1AlertMaintenanceStore } from "../alerting/maintenance";
import { createAlertRepository, createD1AlertDatabase } from "../alerting/repository";
import { createPersistedTemplateTriggerResolver } from "../alerting/template-trigger-live";
import {
  type AlertChannelTestDelivery,
  createAlertApiStore,
  createAlertChannelTestAttemptStore,
  createD1AlertStoreDatabase,
} from "../api/alert-store";
import { apiError } from "../api/http";
import {
  type AuthenticatedApiRateLimiterNamespace,
  enforceAuthenticatedApiRateLimit,
} from "../api/rate-limit";
import type { ReportObjectMetadataBucket } from "../api/report-object-metadata";
import {
  createApiAssessmentRepository,
  createApiReportRepository,
  createD1TenantAssessmentStore,
  createD1TenantReportStore,
} from "../api/repository";
import {
  type ApiHandlerDependencies,
  apiAccessErrorResponse,
  routeApiV1Request,
} from "../api/routes";
import { AuthenticatedApiRateLimiter as AuthenticatedApiRateLimiterBase } from "../coordination/authenticated-api-rate-limiter";
import type { TenantCoordinator } from "../coordination/tenant-coordinator";
import { createD1DomainCleanupStore } from "../data/domain-cleanup";
import { createD1DomainSnapshotStore } from "../data/domain-snapshots";
import { createD1MonitoredDomainStore } from "../data/domains";
import { resolveDefaultTenantId, type TenantDatabase } from "../data/tenant";
import { createAuthorizationPublisher } from "../dns/authorization-publisher";
import { createD1ReportAuthorizationDnsRepository } from "../dns/report-authorization-repository";
import {
  createReportAuthorizationDnsService,
  type ReportAuthorizationDnsService,
} from "../dns/report-authorization-service";
import { normalizeMonitoredDomain } from "../domains/records";
import { createAssessmentFeatureRepository } from "../features/assessments";
import { createD1DiagnosticsRepository } from "../features/diagnostics";
import { createD1ExportRepository } from "../features/export/d1-repository";
import {
  createD1ExportPersistenceDatabase,
  createD1ScheduledExportRepository,
} from "../features/exports/persistence";
import { createD1OverviewRepository } from "../features/overview";
import { createD1ReportsFeatureRepository } from "../features/reports";
import { createD1RolloutRepository } from "../features/rollout";
import { createD1SourceDatabase } from "../features/sources/repository";
import { createD1TlsRptAnalyticsRepository } from "../features/tls/analytics-repository";
import { isSourceAvailabilityPath, sourceAvailabilityResponse } from "../legal/source-availability";
import { createD1MtaStsPolicyRepository } from "../mta-sts/repository";
import { createDelegationExitBundle } from "../onboarding/delegation-exit";
import type { VersionedR2Bucket } from "../reference-data/versioned-r2";
import {
  AccessConfigurationError,
  type AccessEnvironment,
  AccessTokenMissingError,
  type AccessVerificationOptions,
  authenticateAccessRequest,
  type ResolvedAccessEnvironment,
  resolveAccessEnvironment,
  resolveStoreFirstSecret,
  type SecretSource,
  type SecretStoreBinding,
} from "../security/access";
import { createLogger, createOperationContext, type OperationContext } from "../shared/logging";
import { createResolver } from "../shared/resolver";
import type { IngestMessage } from "../shared/types";
import type { ArchiveBucket } from "../storage/archive";
import {
  createD1FailureRetentionDatabase,
  purgeFailureReport,
  purgeFailureReportsForDomain,
} from "../storage/failure-retention";

export type { Finding, ReportType } from "../shared/types";
export class AuthenticatedApiRateLimiter extends AuthenticatedApiRateLimiterBase {}

const logger = createLogger("app");

interface AppEnvironment extends AccessEnvironment {
  ASSETS?: Pick<Fetcher, "fetch">;
  DB?: TenantDatabase;
  DEFAULT_TENANT_ID?: string;
  REPORTING_DOMAIN?: string;
  DNS_RESOLVER_PRIMARY?: string;
  DNS_RESOLVER_SECONDARY?: string;
  REPORT_AUTH_DNS?: ReportAuthorizationDnsService;
  REPORT_AUTH_DNS_TOKEN?: string;
  REPORT_AUTH_ZONE_ID?: string;
  REPORT_AUTH_DNS_TOKEN_STORE?: SecretStoreBinding;
  REPORT_AUTH_ZONE_ID_STORE?: SecretStoreBinding;
  TENANT_COORDINATOR?: DurableObjectNamespace<TenantCoordinator>;
  ARCHIVE?: ArchiveBucket;
  REFERENCE_DATA?: VersionedR2Bucket;
  INGEST_QUEUE?: { send(message: IngestMessage): Promise<unknown> };
  MAX_RAW_REPORT_BYTES?: string;
  EMAIL?: SendEmail;
  NOTIFICATION_FROM_ADDRESS?: string;
  WEBHOOK_SIGNING_SECRET?: string;
  WEBHOOK_SIGNING_SECRET_STORE?: SecretStoreBinding;
  APPLICATION_BASE_URL?: string;
  AUTHENTICATED_API_RATE_LIMITER?: AuthenticatedApiRateLimiterNamespace;
}

export interface AppScheduledDependencies {
  readonly authorizationDns?: Pick<ReportAuthorizationDnsService, "processDue">;
}

export async function handleAppScheduled(
  env: AppEnvironment,
  dependencies: AppScheduledDependencies = {},
): Promise<void> {
  const authorizationDns = dependencies.authorizationDns ?? (await reportAuthorizationDnsFor(env));
  if (authorizationDns === undefined || authorizationDns === null) {
    throw new Error("Authorization cleanup schedule is not configured.");
  }
  const result = await authorizationDns.processDue();
  if (result.unavailable > 0) {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "error",
        event: "authorization-cleanup-unavailable",
        worker: "app",
        processed: result.processed,
        unavailable: result.unavailable,
      }),
    );
  }
}

export async function handleAppRequest(
  request: Request,
  env: AppEnvironment,
  verification: AccessVerificationOptions = {},
): Promise<Response> {
  const context = createOperationContext(request.headers.get("x-correlation-id") ?? undefined);
  const url = new URL(request.url);

  if (url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/")) {
    let identity;
    let accessEnvironment: ResolvedAccessEnvironment;
    try {
      accessEnvironment = await resolveAccessEnvironment(env);
      identity = await authenticateAccessRequest(request, accessEnvironment, verification);
    } catch (error) {
      if (error instanceof AccessConfigurationError) {
        logAccessConfigurationError(error, context);
      }
      return apiAccessErrorResponse(error);
    }
    const rateLimitRejection = await enforceAuthenticatedApiRateLimit(
      identity,
      env.AUTHENTICATED_API_RATE_LIMITER,
    );
    if (rateLimitRejection !== null) return rateLimitRejection;
    if (env.DB === undefined) {
      return apiError(500, "configuration-error", "Internal configuration error");
    }
    const tenantId = resolveDefaultTenantId(env.DEFAULT_TENANT_ID);
    const coordinator = env.TENANT_COORDINATOR?.getByName(tenantId) ?? undefined;
    const assessmentRepository = createApiAssessmentRepository(
      createD1TenantAssessmentStore(env.DB),
    );
    const alertRepository = createAlertRepository(createD1AlertDatabase(env.DB as D1Database));
    const domains = createD1MonitoredDomainStore(env.DB);
    const snapshots = createD1DomainSnapshotStore(env.DB as D1Database);
    const primaryEndpoint = env.DNS_RESOLVER_PRIMARY;
    const secondaryEndpoint = env.DNS_RESOLVER_SECONDARY;
    let alerts: ReturnType<typeof createAlertApiStore>;
    try {
      alerts = await alertApiStore(env, alertRepository, coordinator);
    } catch (error) {
      if (error instanceof AccessConfigurationError) {
        logAccessConfigurationError(error, context);
      }
      return apiError(500, "configuration-error", "Internal configuration error");
    }
    const authorizationDns = lazyReportAuthorizationDnsFor(env);
    const reportImport = reportImportFor(env);
    const reportSurfaces = createD1ReportsFeatureRepository(env.DB);
    const archive = env.ARCHIVE;
    const objectMetadataArchive = reportObjectMetadataArchive(archive);
    const templateTrigger = templateTriggerFor(env, env.DB, tenantId, alertRepository, context);
    const scheduledExports =
      archive === undefined
        ? undefined
        : createD1ScheduledExportRepository(
            createD1ExportPersistenceDatabase(env.DB as D1Database),
            archive as R2Bucket,
          );
    const reportingDomain = env.REPORTING_DOMAIN?.trim();
    const resolverEndpoints =
      primaryEndpoint === undefined || secondaryEndpoint === undefined
        ? null
        : { primaryEndpoint, secondaryEndpoint };
    const response = await routeApiV1Request(request, {
      accessEnvironment,
      accessVerification: verification,
      tenantId,
      reports: createApiReportRepository(createD1TenantReportStore(env.DB)),
      assessments: assessmentRepository,
      reportSurfaces,
      failureReports: reportSurfaces,
      ...(archive === undefined
        ? {}
        : {
            purgeReport: (scopeTenantId: string, reportId: number) =>
              purgeFailureReport({
                database: createD1FailureRetentionDatabase(env.DB as D1Database),
                archive,
                tenantId: scopeTenantId,
                reportId,
              }),
            purgeDomain: (scopeTenantId: string, policyDomain: string, limit: number) =>
              purgeFailureReportsForDomain({
                database: createD1FailureRetentionDatabase(env.DB as D1Database),
                archive,
                tenantId: scopeTenantId,
                policyDomain,
                limit,
              }),
          }),
      reportEvidence: reportSurfaces,
      ...(archive === undefined ? {} : { archive }),
      ...(objectMetadataArchive === undefined ? {} : { objectMetadataArchive }),
      sourceSurfaces: createD1SourceDatabase(env.DB as D1Database),
      assessmentSurfaces: createAssessmentFeatureRepository(assessmentRepository, env.DB),
      tlsSurfaces: createD1TlsRptAnalyticsRepository(env.DB),
      diagnostics: createD1DiagnosticsRepository(env.DB),
      rollout: createD1RolloutRepository(env.DB as D1Database, env.REFERENCE_DATA),
      alerts,
      ...(reportingDomain === undefined || reportingDomain === ""
        ? {}
        : {
            overview: createD1OverviewRepository({
              database: env.DB,
              domains,
              snapshots,
              alerts: alertRepository,
              reportingDomain,
            }),
          }),
      exports: createD1ExportRepository(env.DB),
      ...(scheduledExports === undefined ? {} : { scheduledExports }),
      ...(reportImport === undefined ? {} : { reportImport }),
      ...(templateTrigger === undefined ? {} : { templateTrigger }),
      domains,
      snapshots,
      cleanup: createD1DomainCleanupStore(env.DB as D1Database),
      ...(authorizationDns === null ? {} : { authorizationDns }),
      loadDelegationExitBundle: async (scopeTenantId, policyDomain, records) => {
        const current = await createD1MtaStsPolicyRepository(env.DB as D1Database).findCurrent(
          scopeTenantId,
          policyDomain,
        );
        const publishedAt = current?.publishedAt;
        if (
          current === null ||
          publishedAt === undefined ||
          publishedAt === null ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(publishedAt)
        ) {
          return null;
        }
        return createDelegationExitBundle({
          domain: policyDomain,
          ...records,
          mtaStsPolicy: {
            id: current.document.policyId,
            mode: current.document.mode,
            maxAgeSeconds: current.document.maxAge,
            mxPatterns: current.document.mxPatterns,
            publishedAt,
          },
          changeHistory: [
            {
              at: publishedAt,
              kind: "mta-sts-policy",
              action: "published",
              summary: "Current published MTA-STS policy exported.",
            },
          ],
        });
      },
      ...(reportingDomain === undefined || reportingDomain === "" ? {} : { reportingDomain }),
      ...(resolverEndpoints === null
        ? {}
        : {
            createVerificationResolver: (): ReturnType<typeof createResolver> =>
              createResolver(resolverEndpoints),
          }),
      ...(coordinator === undefined ? {} : { coordinator }),
    });
    response.headers.set("x-correlation-id", context.correlationId);
    return response;
  }

  try {
    await authenticateAccessRequest(request, env, verification);
  } catch (error) {
    if (error instanceof AccessConfigurationError) {
      logAccessConfigurationError(error, context);
      return new Response("Internal configuration error", {
        status: 500,
        headers: { "x-correlation-id": context.correlationId },
      });
    }

    const status = error instanceof AccessTokenMissingError ? 401 : 403;
    logger.warn("request-rejected", context, {
      outcome: "rejected",
      httpStatus: status,
    });
    return new Response("Access denied", {
      status,
      headers: { "x-correlation-id": context.correlationId },
    });
  }

  if (isSourceAvailabilityPath(url.pathname)) {
    logger.info("request-received", context, {
      outcome: "accepted",
      httpStatus: 200,
    });
    return sourceAvailabilityResponse();
  }

  if (url.pathname === "/api/health") {
    logger.info("request-received", context, {
      outcome: "accepted",
      httpStatus: 200,
    });
    return Response.json(
      { status: "ok" },
      { headers: { "x-correlation-id": context.correlationId } },
    );
  }

  if (env.ASSETS !== undefined) {
    const response = await env.ASSETS.fetch(request);
    logger.info("request-received", context, {
      outcome: "accepted",
      httpStatus: response.status,
    });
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

async function alertApiStore(
  env: AppEnvironment,
  repository: ReturnType<typeof createAlertRepository>,
  coordinator: DurableObjectStub<TenantCoordinator> | undefined,
): Promise<ReturnType<typeof createAlertApiStore>> {
  const database = createD1AlertStoreDatabase(env.DB as D1Database);
  const alertHref = canonicalAlertHref(env.APPLICATION_BASE_URL);
  if (alertHref === null) {
    const unavailable: AlertChannelTestDelivery = {
      test: () => Promise.reject(new Error("Application base URL is not configured safely.")),
    };
    return createAlertApiStore(database, repository, unavailable);
  }
  const webhookSigningSecret = await resolveStoreFirstSecret(
    env.WEBHOOK_SIGNING_SECRET_STORE,
    env.WEBHOOK_SIGNING_SECRET,
    {
      secretName: "WEBHOOK_SIGNING_SECRET",
      validate: nonBlankStoreValue,
    },
  );
  const delivery = createAlertChannelDelivery({
    channels: createAlertChannelTargetStore(createD1AlertChannelDatabase(env.DB as D1Database)),
    email:
      env.EMAIL ??
      ({
        send: () => Promise.reject(new Error("Email delivery is unavailable.")),
      } satisfies Pick<SendEmail, "send">),
    emailFrom: notificationSender(env.NOTIFICATION_FROM_ADDRESS, env.REPORTING_DOMAIN),
    alertHref,
    ...(coordinator === undefined
      ? {}
      : { chatCeiling: createDurableChatChannelCeiling(coordinator) }),
    ...(webhookSigningSecret === undefined || webhookSigningSecret === ""
      ? {}
      : { webhookSigningSecret }),
  });
  return createAlertApiStore(
    database,
    repository,
    createAlertChannelTestDelivery({
      delivery,
      attempts: createAlertChannelTestAttemptStore(database),
    }),
  );
}

function notificationSender(
  value: string | undefined,
  reportingDomain: string | undefined,
): string {
  const sender = value?.trim() ?? "";
  const domain = reportingDomain?.trim().toLowerCase() ?? "";
  const at = sender.lastIndexOf("@");
  const localPart = sender.slice(0, at);
  const safeLocalPart = Array.from(localPart).every((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint > 0x20 && codePoint !== 0x7f && character !== "@";
  });
  return at > 0 && safeLocalPart && sender.slice(at + 1).toLowerCase() === domain ? sender : "";
}

function canonicalAlertHref(value: string | undefined): string | null {
  if (value === undefined) return null;
  try {
    const base = new URL(value);
    if (
      base.protocol !== "https:" ||
      base.username !== "" ||
      base.password !== "" ||
      base.pathname !== "/" ||
      base.search !== "" ||
      base.hash !== ""
    ) {
      return null;
    }
    return new URL("/alerts", base).toString();
  } catch {
    return null;
  }
}

async function reportAuthorizationDnsFor(
  env: AppEnvironment,
): Promise<ReportAuthorizationDnsService | null> {
  const reportingDomain = normalizeMonitoredDomain(env.REPORTING_DOMAIN ?? "");
  const tenantId = env.DEFAULT_TENANT_ID?.trim() ?? "";
  let local: ReportAuthorizationDnsService | null = null;
  if (reportingDomain !== null && tenantId !== "" && env.DB !== undefined) {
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
    if (apiToken !== "" && zoneId !== "") {
      local = createReportAuthorizationDnsService({
        tenantId,
        reportingDomain,
        repository: createD1ReportAuthorizationDnsRepository(env.DB),
        publisher: createAuthorizationPublisher({ apiToken, zoneId }),
      });
    }
  }

  const remote = env.REPORT_AUTH_DNS;
  if (remote === undefined) return local;
  if (local === null) return remote;
  return {
    async reconcile(policyDomain) {
      try {
        const result = await remote.reconcile(policyDomain);
        return result.status === "unavailable" ? local.reconcile(policyDomain) : result;
      } catch {
        return local.reconcile(policyDomain);
      }
    },
    async processDue() {
      try {
        const result = await remote.processDue();
        if (result.unavailable === 0) return result;
        const fallback = await local.processDue();
        return {
          processed: result.processed + fallback.processed,
          unavailable: fallback.unavailable,
        };
      } catch {
        return local.processDue();
      }
    },
  };
}

function lazyReportAuthorizationDnsFor(
  env: AppEnvironment,
): Pick<ReportAuthorizationDnsService, "reconcile"> | null {
  const hasRemote = env.REPORT_AUTH_DNS !== undefined;
  const hasLocalConfiguration =
    env.DB !== undefined &&
    normalizeMonitoredDomain(env.REPORTING_DOMAIN ?? "") !== null &&
    (env.DEFAULT_TENANT_ID?.trim() ?? "") !== "" &&
    (env.REPORT_AUTH_DNS_TOKEN_STORE !== undefined || env.REPORT_AUTH_DNS_TOKEN !== undefined) &&
    (env.REPORT_AUTH_ZONE_ID_STORE !== undefined || env.REPORT_AUTH_ZONE_ID !== undefined);
  if (!hasRemote && !hasLocalConfiguration) return null;

  let service: Promise<ReportAuthorizationDnsService | null> | undefined;
  return {
    async reconcile(policyDomain) {
      service ??= reportAuthorizationDnsFor(env);
      const resolved = await service;
      return resolved === null ? { status: "unavailable" } : resolved.reconcile(policyDomain);
    },
  };
}

function logAccessConfigurationError(
  error: AccessConfigurationError,
  context: ReturnType<typeof createOperationContext>,
): void {
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      event: "access-configuration-error",
      worker: "app",
      correlationId: context.correlationId,
      secretName: error.secretName,
      secretSource: error.secretSource,
      failure: error.failure,
    }),
  );
}

function nonBlankStoreValue(value: string, source: SecretSource): boolean {
  return source === "direct" || value.trim() !== "";
}

function reportImportFor(env: AppEnvironment): ApiHandlerDependencies["reportImport"] {
  const reportingDomain = env.REPORTING_DOMAIN?.trim();
  if (
    env.DB === undefined ||
    env.ARCHIVE === undefined ||
    env.INGEST_QUEUE === undefined ||
    reportingDomain === undefined ||
    reportingDomain === "" ||
    env.MAX_RAW_REPORT_BYTES === undefined
  ) {
    return undefined;
  }
  const maxRawBytes = optionalPositiveInteger(env.MAX_RAW_REPORT_BYTES);
  if (maxRawBytes === null) return undefined;
  return {
    reportingDomain,
    domains: createD1MonitoredDomainStore(env.DB),
    archive: env.ARCHIVE,
    queue: env.INGEST_QUEUE,
    maxRawBytes,
  };
}

function reportObjectMetadataArchive(
  archive: ArchiveBucket | undefined,
): ReportObjectMetadataBucket | undefined {
  if (archive === undefined || !("head" in archive) || typeof archive.head !== "function") {
    return undefined;
  }
  return archive as ArchiveBucket & ReportObjectMetadataBucket;
}

function templateTriggerFor(
  env: AppEnvironment,
  tenantDatabase: TenantDatabase,
  tenantId: string,
  alerts: ReturnType<typeof createAlertRepository>,
  context: OperationContext,
): ApiHandlerDependencies["templateTrigger"] {
  const emailFrom = notificationSender(env.NOTIFICATION_FROM_ADDRESS, env.REPORTING_DOMAIN);
  const alertHref = canonicalAlertHref(env.APPLICATION_BASE_URL);
  if (env.EMAIL === undefined || emailFrom === "" || alertHref === null) return undefined;

  const database = tenantDatabase as D1Database;
  const channels = createAlertChannelTargetStore(createD1AlertChannelDatabase(database));
  const eventDelivery = createAlertChannelDelivery({
    channels,
    email: env.EMAIL,
    emailFrom,
    alertHref,
  });
  const digestDelivery = createAlertDigestDelivery({
    channels,
    email: env.EMAIL,
    emailFrom,
    tenantId,
    alertHref,
  });
  return {
    resolveTrigger: createPersistedTemplateTriggerResolver({
      tenantId,
      alerts,
      digests: createD1AlertMaintenanceStore(createD1AlertDatabase(database)),
    }),
    async resolveVerifiedEmailDelivery() {
      const channelId = await singleEnabledEmailChannelId(database, tenantId);
      return {
        async dispatch(event) {
          const result = await eventDelivery.deliver(
            channelId,
            { ...event, channelIds: [channelId] },
            {
              eventId: null,
              notificationId: `template-trigger:${crypto.randomUUID()}`,
            },
          );
          if (result.outcome !== "delivered") throw new Error("template email was not delivered");
        },
        async deliverDigest(digest) {
          const result = await digestDelivery.deliver({ ...digest, channelId });
          if (result.outcome !== "delivered") throw new Error("digest email was not delivered");
        },
      };
    },
    log(event) {
      console.log(
        JSON.stringify({
          event: "template-trigger-send",
          worker: "app",
          correlationId: context.correlationId,
          template: event.template,
          timestamp: event.timestamp,
        }),
      );
    },
  };
}

async function singleEnabledEmailChannelId(
  database: D1Database,
  tenantId: string,
): Promise<string> {
  const result = await database
    .prepare(
      `SELECT tenant_id, channel_id
       FROM alert_channel
       WHERE tenant_id = ? AND kind = 'email' AND enabled = 1
       ORDER BY channel_id
       LIMIT 2`,
    )
    .bind(tenantId)
    .all<{ tenant_id: string; channel_id: string }>();
  if (result.results.length !== 1) {
    throw new Error("a single enabled email channel is required");
  }
  const channel = result.results[0];
  if (
    channel?.tenant_id !== tenantId ||
    typeof channel.channel_id !== "string" ||
    channel.channel_id.trim() === ""
  ) {
    throw new Error("enabled email channel lookup returned an invalid row");
  }
  return channel.channel_id;
}

function optionalPositiveInteger(value: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export default {
  fetch(request, env): Promise<Response> {
    return handleAppRequest(request, {
      ...env,
      TENANT_COORDINATOR: env.TENANT_COORDINATOR as DurableObjectNamespace<TenantCoordinator>,
      AUTHENTICATED_API_RATE_LIMITER:
        env.AUTHENTICATED_API_RATE_LIMITER as unknown as AuthenticatedApiRateLimiterNamespace,
      REPORT_AUTH_DNS: env.REPORT_AUTH_DNS as unknown as ReportAuthorizationDnsService,
    });
  },
  scheduled(_controller, env): Promise<void> {
    return handleAppScheduled({
      ...env,
      TENANT_COORDINATOR: env.TENANT_COORDINATOR as DurableObjectNamespace<TenantCoordinator>,
      AUTHENTICATED_API_RATE_LIMITER:
        env.AUTHENTICATED_API_RATE_LIMITER as unknown as AuthenticatedApiRateLimiterNamespace,
      REPORT_AUTH_DNS: env.REPORT_AUTH_DNS as unknown as ReportAuthorizationDnsService,
    });
  },
} satisfies ExportedHandler<Cloudflare.AppEnv>;
