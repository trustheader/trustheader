import { describe, expect, it, vi } from 'vitest';

import { handleAppRequest, handleAppScheduled } from '../../src/workers/app';
import {
  cleanupCandidate,
  type DomainCleanupStore,
} from '../../src/data/domain-cleanup';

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

  it('mounts the tenant-scoped alert API store in the app Worker', async () => {
    const captured: { sql?: string; bindings?: unknown[] } = {};
    const statement = {
      bind(...values: unknown[]) {
        captured.bindings = values;
        return statement;
      },
      all() {
        return Promise.resolve({ results: [] });
      },
      first() {
        return Promise.resolve(null);
      },
      run() {
        return Promise.resolve({});
      },
    };
    const issuer = 'https://example-team.cloudflareaccess.com';
    const audience = 'a'.repeat(32);

    const response = await handleAppRequest(
      new Request('https://dashboard.example.invalid/api/v1/alerts/rules', {
        headers: { 'cf-access-jwt-assertion': 'verified-by-test-double' },
      }),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        DEFAULT_TENANT_ID: 'tenant-a',
        DB: {
          prepare(sql: string) {
            captured.sql = sql;
            return statement;
          },
        },
      },
      {
        verifyToken: () =>
          Promise.resolve({
            aud: audience,
            iss: issuer,
            exp: Math.floor(Date.now() / 1000) + 60,
          }),
      },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      apiVersion: 'v1',
      status: 'ok',
      data: { rules: [] },
    });
    expect(captured.sql).toMatch(/FROM alert_rule/iu);
    expect(captured.bindings).toEqual(['tenant-a']);
  });

  it('returns the stable configuration envelope for a malformed import ceiling', async () => {
    const issuer = 'https://example-team.cloudflareaccess.com';
    const audience = 'a'.repeat(32);
    const response = await handleAppRequest(
      new Request(
        'https://dashboard.example.invalid/api/v1/reports/import?policyDomain=example.invalid',
        {
          method: 'POST',
          headers: {
            'cf-access-jwt-assertion': 'verified-by-test-double',
            'content-type': 'application/xml',
          },
          body: '<feedback/>',
        },
      ),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        DEFAULT_TENANT_ID: 'tenant-a',
        DB: { prepare: vi.fn() },
        REPORTING_DOMAIN: 'reports.example.invalid',
        ARCHIVE: {
          put: vi.fn(),
          get: vi.fn(),
          delete: vi.fn(),
        },
        INGEST_QUEUE: { send: vi.fn() },
        MAX_RAW_REPORT_BYTES: 'invalid',
      },
      {
        verifyToken: () =>
          Promise.resolve({
            aud: audience,
            iss: issuer,
            exp: Math.floor(Date.now() / 1000) + 60,
          }),
      },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      status: 'error',
      error: { code: 'configuration-error' },
    });
  });

  it('treats a whitespace-only reporting domain as absent for overview', async () => {
    const issuer = 'https://example-team.cloudflareaccess.com';
    const audience = 'a'.repeat(32);
    const response = await handleAppRequest(
      new Request('https://dashboard.example.invalid/api/v1/overview', {
        headers: { 'cf-access-jwt-assertion': 'verified-by-test-double' },
      }),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        DEFAULT_TENANT_ID: 'tenant-a',
        DB: { prepare: vi.fn() },
        REPORTING_DOMAIN: '   ',
      },
      {
        verifyToken: () =>
          Promise.resolve({
            aud: audience,
            iss: issuer,
            exp: Math.floor(Date.now() / 1000) + 60,
          }),
      },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      status: 'error',
      error: { code: 'configuration-error' },
    });
  });

  it('retries due authorization cleanup candidates on the app schedule', async () => {
    const candidate = cleanupCandidate({
      recordName: 'example.invalid._report._dmarc.reports.example.invalid',
      recordValue: 'v=DMARC1;',
      policyDomain: 'example.invalid',
      reportingDomain: 'reports.example.invalid',
      now: '2026-08-19T00:00:00.000Z',
    });
    const due = vi.fn(() => Promise.resolve([candidate]));
    const complete = vi.fn(() => Promise.resolve());
    const cleanup = {
      due,
      hasCentralReference: vi.fn(() => Promise.resolve(false)),
      complete,
      retain: vi.fn(() => Promise.resolve()),
      retry: vi.fn(() => Promise.resolve()),
    } as unknown as DomainCleanupStore;
    const publisher = {
      publish: vi.fn(),
      remove: vi.fn(() => Promise.resolve({ status: 'deleted' as const })),
    };

    await handleAppScheduled(
      {},
      {
        cleanup,
        publisher,
        now: () => new Date('2026-08-19T01:00:00.000Z'),
      },
    );

    expect(due).toHaveBeenCalledWith('2026-08-19T01:00:00.000Z', 25);
    expect(publisher.remove.mock.calls).toEqual([
      [candidate.recordName, candidate.recordValue],
    ]);
    expect(complete.mock.calls).toEqual([
      [candidate, '2026-08-19T01:00:00.000Z'],
    ]);
  });

  it('continues scheduled cleanup after one candidate throws', async () => {
    const first = cleanupCandidate({
      recordName: 'first.invalid._report._dmarc.reports.example.invalid',
      recordValue: 'v=DMARC1;',
      policyDomain: 'first.invalid',
      reportingDomain: 'reports.example.invalid',
      now: '2026-08-19T00:00:00.000Z',
    });
    const second = cleanupCandidate({
      recordName: 'second.invalid._report._dmarc.reports.example.invalid',
      recordValue: 'v=DMARC1;',
      policyDomain: 'second.invalid',
      reportingDomain: 'reports.example.invalid',
      now: '2026-08-19T00:00:00.000Z',
    });
    const complete = vi.fn(() => Promise.resolve());
    const cleanup = {
      due: vi.fn(() => Promise.resolve([first, second])),
      hasCentralReference: vi.fn(() => Promise.resolve(false)),
      complete,
      retain: vi.fn(() => Promise.resolve()),
      retry: vi.fn(() => Promise.resolve()),
    } as unknown as DomainCleanupStore;
    const publisher = {
      publish: vi.fn(),
      remove: vi
        .fn()
        .mockRejectedValueOnce(new Error('transport exploded'))
        .mockResolvedValueOnce({ status: 'already-absent' as const }),
    };
    const error = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    try {
      await expect(
        handleAppScheduled({}, { cleanup, publisher }),
      ).resolves.toBeUndefined();
    } finally {
      error.mockRestore();
    }

    expect(publisher.remove.mock.calls).toEqual([
      [first.recordName, first.recordValue],
      [second.recordName, second.recordValue],
    ]);
    expect(complete).toHaveBeenCalledWith(second, expect.any(String));
  });
});
