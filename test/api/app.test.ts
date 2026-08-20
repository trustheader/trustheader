import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { handleAppRequest, handleAppScheduled } from '../../src/workers/app';
import {
  cleanupCandidate,
  type DomainCleanupStore,
} from '../../src/data/domain-cleanup';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));

describe('application API integration', () => {
  it('configures one canonical application base URL on the app Worker', () => {
    const config = readFileSync(`${repositoryRoot}/wrangler.jsonc`, 'utf8');
    const appStart = config.indexOf('"app": {');
    const publicStart = config.indexOf('"public": {', appStart);
    expect(appStart).toBeGreaterThanOrEqual(0);
    expect(publicStart).toBeGreaterThan(appStart);

    const appConfig = config.slice(appStart, publicStart);
    const matches = appConfig.match(
      /"APPLICATION_BASE_URL"\s*:\s*"https:\/\/[^"/]+"/gu,
    );
    expect(matches).toHaveLength(1);
  });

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
    expect(response.headers.get('x-correlation-id')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    );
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
        APPLICATION_BASE_URL: 'https://app.example.invalid',
        WEBHOOK_SIGNING_SECRET: '',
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

  it('rejects an application base URL path prefix through the existing API error envelope', async () => {
    const issuer = 'https://example-team.cloudflareaccess.com';
    const audience = 'a'.repeat(32);
    const response = await handleAppRequest(
      new Request(
        'https://dashboard.example.invalid/api/v1/alerts/channels/primary/test',
        {
          method: 'POST',
          headers: { 'cf-access-jwt-assertion': 'verified-by-test-double' },
        },
      ),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        DEFAULT_TENANT_ID: 'tenant-a',
        DB: alertChannelTestDatabase(),
        APPLICATION_BASE_URL: 'https://app.example.invalid/prefix',
        EMAIL: { send: () => Promise.resolve({ messageId: 'sent' }) },
        NOTIFICATION_FROM_ADDRESS: 'alerts@example.invalid',
        REPORTING_DOMAIN: 'example.invalid',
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
      error: { code: 'internal-error', message: 'Internal server error' },
    });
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

function alertChannelTestDatabase() {
  interface Statement {
    readonly sql: string;
    bindings: unknown[];
    bind(...values: unknown[]): Statement;
    first(): Promise<Record<string, unknown> | null>;
    all(): Promise<{ results: Record<string, unknown>[] }>;
    run(): Promise<Record<string, unknown>>;
  }
  const prepare = (sql: string): Statement => {
    const statement: Statement = {
      sql,
      bindings: [],
      bind(...values) {
        statement.bindings = values;
        return statement;
      },
      first() {
        const fullDeliveryRow = /kind, enabled, target/iu.test(sql);
        return Promise.resolve({
          tenant_id: 'tenant-a',
          channel_id: 'primary',
          kind: 'email',
          target: 'operator@example.invalid',
          ...(fullDeliveryRow ? { enabled: 1 } : {}),
        });
      },
      all: () => Promise.resolve({ results: [] }),
      run: () => Promise.resolve({}),
    };
    return statement;
  };
  return {
    prepare,
    batch(statements: readonly Statement[]) {
      const attempt = statements[0]?.bindings ?? [];
      return Promise.resolve([
        {
          results: [
            {
              tenant_id: attempt[0],
              attempt_id: attempt[1],
              event_id: attempt[2],
              digest_id: attempt[3],
              channel_id: attempt[4],
              attempt_number: attempt[5],
              at: attempt[6],
              outcome: attempt[7],
              status_code: attempt[8],
              detail: attempt[9],
            },
          ],
        },
        { results: [{ tenant_id: 'tenant-a', channel_id: 'primary' }] },
      ]);
    },
  } as unknown as D1Database;
}
