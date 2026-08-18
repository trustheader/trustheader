import { describe, expect, it, vi } from 'vitest';

import { handleAppRequest } from '../../src/workers/app';

describe('application API integration', () => {
  it('returns the API error envelope before exposing configuration to an unauthenticated caller', async () => {
    const response = await handleAppRequest(
      new Request(
        'https://dashboard.example.invalid/api/v1/reports?policyDomain=example.invalid',
      ),
      {
        ACCESS_TEAM_DOMAIN: 'https://example-team.cloudflareaccess.com',
        ACCESS_POLICY_AUD: 'a'.repeat(32),
      },
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toBe(
      'application/json; charset=utf-8',
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      apiVersion: 'v1',
      status: 'error',
      error: { code: 'authentication-required', message: 'Access denied' },
    });
  });

  it('routes an authenticated API v1 read through the tenant-scoped D1 store', async () => {
    const captured: { sql?: string; bindings?: unknown[] } = {};
    const statement = {
      bind(...values: unknown[]) {
        captured.bindings = values;
        return statement;
      },
      first() {
        return Promise.resolve(null);
      },
      all() {
        return Promise.resolve({ results: [] });
      },
      run() {
        return Promise.resolve({});
      },
    };
    const database = {
      prepare(sql: string) {
        captured.sql = sql;
        return statement;
      },
    };
    const issuer = 'https://example-team.cloudflareaccess.com';
    const audience = 'a'.repeat(32);
    const verifyToken = vi.fn(() =>
      Promise.resolve({
        aud: audience,
        iss: issuer,
        exp: Math.floor(Date.now() / 1000) + 60,
        nbf: Math.floor(Date.now() / 1000) - 60,
      }),
    );

    const response = await handleAppRequest(
      new Request(
        'https://dashboard.example.invalid/api/v1/reports?policyDomain=example.invalid&limit=25',
        { headers: { 'cf-access-jwt-assertion': 'verified-by-test-double' } },
      ),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        DEFAULT_TENANT_ID: 'tenant-a',
        DB: database,
      },
      {
        verifyToken,
      },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      apiVersion: 'v1',
      status: 'ok',
      data: { reports: [] },
    });
    expect(captured.sql).toMatch(/WHERE\s+tenant_id\s*=\s*\?/iu);
    expect(captured.bindings).toEqual(['tenant-a', 'example.invalid', 25]);
    expect(verifyToken).toHaveBeenCalledTimes(2);
  });
});
