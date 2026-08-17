import { describe, expect, it } from 'vitest';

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

  it('serves the public policy path without credentials', async () => {
    const response = handlePublicRequest(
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

  it('does not resolve an app route on the public Worker', () => {
    const response = handlePublicRequest(
      new Request('https://public.example.invalid/api/health'),
    );

    expect(response.status).toBe(404);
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
