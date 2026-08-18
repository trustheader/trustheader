import { describe, expect, it, vi } from 'vitest';

import { handleAppRequest } from '../../src/workers/app';
import { handlePublicRequest } from '../../src/workers/public';

const validAccessEnv = {
  ACCESS_TEAM_DOMAIN: 'https://example-team.cloudflareaccess.com',
  ACCESS_POLICY_AUD:
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
};

describe('Worker route boundaries', () => {
  it('rejects an unauthenticated app request inside the Worker', async () => {
    const response = await handleAppRequest(
      new Request('https://dashboard.example.invalid/api/health'),
      validAccessEnv,
    );

    expect(response.status).toBe(401);
  });

  it('rejects an unauthenticated SPA route before reading an asset', async () => {
    const assetsFetch = vi.fn(() => Promise.resolve(new Response('shell')));
    const response = await handleAppRequest(
      new Request('https://dashboard.example.invalid/assessment/history'),
      { ...validAccessEnv, ASSETS: { fetch: assetsFetch } },
    );

    expect(response.status).toBe(401);
    expect(assetsFetch).not.toHaveBeenCalled();
  });

  it('serves the SPA through the asset binding only after authentication', async () => {
    const assetsFetch = vi.fn(() =>
      Promise.resolve(new Response('<main>Authenticated shell</main>')),
    );
    const request = new Request(
      'https://dashboard.example.invalid/assessment/history',
      {
        headers: { 'cf-access-jwt-assertion': 'verified-by-test-double' },
      },
    );

    const response = await handleAppRequest(
      request,
      { ...validAccessEnv, ASSETS: { fetch: assetsFetch } },
      {
        verifyToken: () =>
          Promise.resolve({
            aud: validAccessEnv.ACCESS_POLICY_AUD,
            iss: validAccessEnv.ACCESS_TEAM_DOMAIN,
            exp: Math.floor(Date.now() / 1000) + 60,
            nbf: Math.floor(Date.now() / 1000) - 60,
          }),
      },
    );

    expect(response.status).toBe(200);
    expect(assetsFetch).toHaveBeenCalledWith(request);
  });

  it('serves the public policy path without credentials', async () => {
    const response = await handlePublicRequest(
      new Request(
        'https://mta-sts.customer.example.invalid/.well-known/mta-sts.txt',
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'text/plain; charset=utf-8',
    );
    expect(await response.text()).toBe(
      'version: STSv1\r\nmode: none\r\nmax_age: 86400\r\n',
    );
  });

  it('does not resolve an app route on the public Worker', async () => {
    const response = await handlePublicRequest(
      new Request('https://public.example.invalid/api/health'),
    );

    expect(response.status).toBe(404);
  });

  it('dispatches the anonymous TLS-report path through its edge rate limit', async () => {
    const limit = vi.fn(() => Promise.resolve({ success: true }));
    const response = await handlePublicRequest(
      new Request('https://reports.example.invalid/v1/tls', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '192.0.2.10',
          'content-length': '2',
          'content-type': 'application/json',
        },
        body: '{}',
      }),
      {
        ARCHIVE: {
          put: vi.fn(),
          get: vi.fn(),
          delete: vi.fn(),
        },
        INGEST_QUEUE: { send: vi.fn() },
        DEFAULT_TENANT_ID: 'default',
        MAX_RAW_REPORT_BYTES: '26214400',
        TLSRPT_RATE_LIMITER: { limit },
      },
    );

    expect(response.status).toBe(415);
    expect(limit).toHaveBeenCalledWith({ key: 'default:192.0.2.10' });
  });

  it('does not resolve a public route on the app Worker after authentication', async () => {
    const response = await handleAppRequest(
      new Request('https://dashboard.example.invalid/.well-known/mta-sts.txt', {
        headers: { 'cf-access-jwt-assertion': 'verified-by-test-double' },
      }),
      validAccessEnv,
      {
        verifyToken: () =>
          Promise.resolve({
            aud: validAccessEnv.ACCESS_POLICY_AUD,
            iss: validAccessEnv.ACCESS_TEAM_DOMAIN,
            exp: Math.floor(Date.now() / 1000) + 60,
            nbf: Math.floor(Date.now() / 1000) - 60,
          }),
      },
    );

    expect(response.status).toBe(404);
  });
});
