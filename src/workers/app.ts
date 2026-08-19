import { createLogger, createOperationContext } from '../shared/logging';
import { apiError } from '../api/http';
import {
  createApiAssessmentRepository,
  createApiReportRepository,
  createD1TenantAssessmentStore,
  createD1TenantReportStore,
} from '../api/repository';
import { createD1ExportRepository } from '../features/export/d1-repository';
import { createD1MonitoredDomainStore } from '../data/domains';
import { createD1DomainSnapshotStore } from '../data/domain-snapshots';
import { createAuthorizationPublisher } from '../dns/authorization-publisher';
import { createResolver } from '../shared/resolver';
import { createD1ReportsFeatureRepository } from '../features/reports';
import { createD1SourceDatabase } from '../features/sources/repository';
import { createAssessmentFeatureRepository } from '../features/assessments';
import { createD1TlsRptAnalyticsRepository } from '../features/tls/analytics-repository';
import { apiAccessErrorResponse, routeApiV1Request } from '../api/routes';
import { resolveDefaultTenantId, type TenantDatabase } from '../data/tenant';
import {
  isSourceAvailabilityPath,
  sourceAvailabilityResponse,
} from '../legal/source-availability';
import {
  AccessConfigurationError,
  AccessTokenMissingError,
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from '../security/access';
import type { TenantCoordinator } from '../coordination/tenant-coordinator';

export type { Finding, ReportType } from '../shared/types';

const logger = createLogger('app');

interface AppEnvironment extends AccessEnvironment {
  ASSETS?: Pick<Fetcher, 'fetch'>;
  DB?: TenantDatabase;
  DEFAULT_TENANT_ID?: string;
  REPORTING_DOMAIN?: string;
  DNS_RESOLVER_PRIMARY?: string;
  DNS_RESOLVER_SECONDARY?: string;
  REPORT_AUTH_DNS_TOKEN?: string;
  REPORT_AUTH_ZONE_ID?: string;
  TENANT_COORDINATOR?: DurableObjectNamespace<TenantCoordinator>;
}

export async function handleAppRequest(
  request: Request,
  env: AppEnvironment,
  verification: AccessVerificationOptions = {},
): Promise<Response> {
  const context = createOperationContext(
    request.headers.get('x-correlation-id') ?? undefined,
  );
  const url = new URL(request.url);

  if (url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/')) {
    try {
      await authenticateAccessRequest(request, env, verification);
    } catch (error) {
      return apiAccessErrorResponse(error);
    }
    if (env.DB === undefined) {
      return apiError(
        500,
        'configuration-error',
        'Internal configuration error',
      );
    }
    const tenantId = resolveDefaultTenantId(env.DEFAULT_TENANT_ID);
    const assessmentRepository = createApiAssessmentRepository(
      createD1TenantAssessmentStore(env.DB),
    );
    const primaryEndpoint = env.DNS_RESOLVER_PRIMARY;
    const secondaryEndpoint = env.DNS_RESOLVER_SECONDARY;
    const apiToken = env.REPORT_AUTH_DNS_TOKEN?.trim();
    const zoneId = env.REPORT_AUTH_ZONE_ID?.trim();
    // An empty secret must read as absent; the publisher throws on a blank
    // credential and that would escape the v1 error envelope.
    const reportAuth =
      apiToken === undefined ||
      apiToken === '' ||
      zoneId === undefined ||
      zoneId === ''
        ? null
        : { apiToken, zoneId };
    const resolverEndpoints =
      primaryEndpoint === undefined || secondaryEndpoint === undefined
        ? null
        : { primaryEndpoint, secondaryEndpoint };
    return routeApiV1Request(request, {
      accessEnvironment: env,
      accessVerification: verification,
      tenantId,
      reports: createApiReportRepository(createD1TenantReportStore(env.DB)),
      assessments: assessmentRepository,
      reportSurfaces: createD1ReportsFeatureRepository(env.DB),
      sourceSurfaces: createD1SourceDatabase(env.DB as D1Database),
      assessmentSurfaces: createAssessmentFeatureRepository(
        assessmentRepository,
        env.DB,
      ),
      tlsSurfaces: createD1TlsRptAnalyticsRepository(env.DB),
      exports: createD1ExportRepository(env.DB),
      domains: createD1MonitoredDomainStore(env.DB),
      snapshots: createD1DomainSnapshotStore(env.DB as D1Database),
      ...(env.REPORTING_DOMAIN === undefined
        ? {}
        : { reportingDomain: env.REPORTING_DOMAIN }),
      ...(resolverEndpoints === null
        ? {}
        : {
            createVerificationResolver: (): ReturnType<typeof createResolver> =>
              createResolver(resolverEndpoints),
          }),
      ...(reportAuth === null
        ? {}
        : {
            authorizationPublisher: createAuthorizationPublisher(reportAuth),
          }),
      ...(env.TENANT_COORDINATOR === undefined
        ? {}
        : { coordinator: env.TENANT_COORDINATOR.getByName(tenantId) }),
    });
  }

  try {
    await authenticateAccessRequest(request, env, verification);
  } catch (error) {
    if (error instanceof AccessConfigurationError) {
      logger.error('operation-failed', context, error, {
        outcome: 'rejected',
        httpStatus: 500,
      });
      return new Response('Internal configuration error', {
        status: 500,
        headers: { 'x-correlation-id': context.correlationId },
      });
    }

    const status = error instanceof AccessTokenMissingError ? 401 : 403;
    logger.warn('request-rejected', context, {
      outcome: 'rejected',
      httpStatus: status,
    });
    return new Response('Access denied', {
      status,
      headers: { 'x-correlation-id': context.correlationId },
    });
  }

  if (isSourceAvailabilityPath(url.pathname)) {
    logger.info('request-received', context, {
      outcome: 'accepted',
      httpStatus: 200,
    });
    return sourceAvailabilityResponse();
  }

  if (url.pathname === '/api/health') {
    logger.info('request-received', context, {
      outcome: 'accepted',
      httpStatus: 200,
    });
    return Response.json(
      { status: 'ok' },
      { headers: { 'x-correlation-id': context.correlationId } },
    );
  }

  if (env.ASSETS !== undefined) {
    const response = await env.ASSETS.fetch(request);
    logger.info('request-received', context, {
      outcome: 'accepted',
      httpStatus: response.status,
    });
    return response;
  }

  logger.info('request-rejected', context, {
    outcome: 'rejected',
    httpStatus: 404,
  });
  return new Response('Not found', {
    status: 404,
    headers: { 'x-correlation-id': context.correlationId },
  });
}

export default {
  fetch(request, env): Promise<Response> {
    return handleAppRequest(request, {
      ...env,
      TENANT_COORDINATOR:
        env.TENANT_COORDINATOR as DurableObjectNamespace<TenantCoordinator>,
    });
  },
} satisfies ExportedHandler<Cloudflare.AppEnv>;
