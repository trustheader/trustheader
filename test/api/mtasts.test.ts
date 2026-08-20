import { describe, expect, it, vi } from 'vitest';

import {
  handleMtastsPreviewRequest,
  MTASTS_PREVIEW_PATH,
  type MtastsPreviewDependencies,
} from '../../src/api/mtasts';
import { DnsResolutionError, type Resolver } from '../../src/shared/resolver';

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com',
  ACCESS_POLICY_AUD: 'a'.repeat(32),
};

function request(query = '?policyDomain=example.invalid', method = 'GET') {
  return new Request(
    `https://dashboard.example.invalid${MTASTS_PREVIEW_PATH}${query}`,
    {
      method,
      headers: { 'cf-access-jwt-assertion': 'synthetic-access-token' },
    },
  );
}

function dependencies(
  overrides: Partial<MtastsPreviewDependencies> = {},
): MtastsPreviewDependencies {
  const resolver: Resolver = {
    query: vi.fn(() =>
      Promise.resolve({
        transport: 'json' as const,
        resolver: 'primary' as const,
        message: {
          Status: 0,
          Answer: [
            {
              name: 'example.invalid.',
              type: 15,
              TTL: 300,
              data: '10 mx1.example.invalid.',
            },
          ],
        },
      }),
    ),
  };
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: 'user-1' })),
    },
    tenantId: 'tenant-a',
    domains: {
      list: vi.fn(() => Promise.resolve([])),
      find: vi.fn(() =>
        Promise.resolve({
          tenant_id: 'tenant-a',
          domain: 'example.invalid',
          added_at: '2026-08-20T00:00:00Z',
          ingest_mode: 'central',
          report_token: 'synthetic-token',
          is_active: 1 as const,
        }),
      ),
      insert: vi.fn(() => Promise.resolve()),
      update: vi.fn(() => Promise.resolve(true)),
      remove: vi.fn(() => Promise.resolve(true)),
      retainedCounts: vi.fn(() =>
        Promise.resolve({ reports: 0, assessmentRuns: 0 }),
      ),
    },
    createVerificationResolver: () => resolver,
    ...overrides,
  };
}

describe('authenticated MTA-STS policy preview', () => {
  it('authenticates inside the concrete handler', async () => {
    const deps = dependencies();
    const response = await handleMtastsPreviewRequest(
      new Request(
        `https://dashboard.example.invalid${MTASTS_PREVIEW_PATH}?policyDomain=example.invalid`,
      ),
      deps,
    );

    expect(response.status).toBe(401);
  });

  it('returns a testing-mode live-MX preview without publishing', async () => {
    const deps = dependencies();
    const response = await handleMtastsPreviewRequest(request(), deps);

    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      data: {
        preview: {
          status: 'preview',
          requiresPublicationConfirmation: true,
          domain: 'example.invalid',
          mode: 'testing',
          mx: ['mx1.example.invalid'],
          body: 'version: STSv1\r\nmode: testing\r\nmx: mx1.example.invalid\r\nmax_age: 1209600\r\n',
        },
      },
    });
    expect(JSON.stringify(body)).toMatch(
      /"dnsRecord":"v=STSv1; id=[A-Za-z0-9]{1,32}"/,
    );
  });

  it('returns 503 when the MX lookup remains retryable', async () => {
    const baseDomains = dependencies().domains;
    if (baseDomains === undefined) throw new Error('missing domain store');
    const unavailable = dependencies({
      createVerificationResolver: () => ({
        query: vi.fn(() =>
          Promise.resolve({
            transport: 'json' as const,
            resolver: 'primary' as const,
            message: { Status: 2 },
          }),
        ),
      }),
    });

    expect(
      (await handleMtastsPreviewRequest(request(), unavailable)).status,
    ).toBe(503);
  });

  it('returns 422 only for a definitive unresolvable MX response', async () => {
    const unresolvable = dependencies({
      createVerificationResolver: () => ({
        query: vi.fn(() =>
          Promise.resolve({
            transport: 'json' as const,
            resolver: 'primary' as const,
            message: { Status: 3 },
          }),
        ),
      }),
    });

    expect(
      (await handleMtastsPreviewRequest(request(), unresolvable)).status,
    ).toBe(422);
  });

  it('returns 503 when the resolver rejects the MX lookup', async () => {
    const unavailable = dependencies({
      createVerificationResolver: () => ({
        query: vi.fn(() =>
          Promise.reject(new DnsResolutionError('DNS query timed out')),
        ),
      }),
    });

    expect(
      (await handleMtastsPreviewRequest(request(), unavailable)).status,
    ).toBe(503);
  });

  it('returns 500 when preview generation fails internally', async () => {
    const broken = dependencies({
      createVerificationResolver: () => {
        throw new Error('synthetic internal failure');
      },
    });

    expect((await handleMtastsPreviewRequest(request(), broken)).status).toBe(
      500,
    );
  });

  it.each([
    request('?policyDomain=example.invalid&extra=true'),
    request('?policyDomain=not_a_domain'),
    request('?policyDomain=example.invalid', 'POST'),
  ])('rejects requests outside the frozen route shape', async (input) => {
    expect(
      (await handleMtastsPreviewRequest(input, dependencies())).status,
    ).toBe(input.method === 'POST' ? 405 : 400);
  });
});
