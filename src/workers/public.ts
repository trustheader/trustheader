import { createLogger, createOperationContext } from '../shared/logging';
import {
  TLSRPT_HTTPS_PATH,
  createTlsrptHttpHandler,
  type TlsrptHttpEnvironment,
} from '../ingest/tlsrpt-http';

export type { ReportType } from '../shared/types';

const logger = createLogger('public');

const inactivePolicy = 'version: STSv1\r\nmode: none\r\nmax_age: 86400\r\n';

interface PublicEnvironment extends TlsrptHttpEnvironment {
  readonly MAX_RAW_REPORT_BYTES: string;
  readonly TLSRPT_RATE_LIMITER: RateLimit;
}

export async function handlePublicRequest(
  request: Request,
  env?: PublicEnvironment,
): Promise<Response> {
  const context = createOperationContext(
    request.headers.get('x-correlation-id') ?? undefined,
  );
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

  if (url.pathname === '/.well-known/mta-sts.txt') {
    logger.info('request-received', context, {
      outcome: 'accepted',
      httpStatus: 200,
    });
    return new Response(inactivePolicy, {
      status: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-correlation-id': context.correlationId,
      },
    });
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
    return handlePublicRequest(request, env);
  },
} satisfies ExportedHandler<Cloudflare.PublicEnv>;
