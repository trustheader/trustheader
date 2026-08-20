import { describe, expect, it } from 'vitest';

import type {
  MtaStsPolicyReadDatabase,
  MtaStsPolicyRow,
} from '../../src/mta-sts/serving';
import { handlePublicRequest } from '../../src/workers/public';

describe('public MTA-STS policy serving', () => {
  it('does not serve an unscoped placeholder when policy persistence is unavailable', async () => {
    const response = await handlePublicRequest(
      new Request('https://mta-sts.example.invalid/.well-known/mta-sts.txt'),
    );

    expect(response.status).toBe(503);
  });

  it('serves the exact CRLF policy for the tenant selected by the mta-sts host', async () => {
    const body =
      'version: STSv1\r\nmode: enforce\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n';
    const database = readDatabase([
      {
        tenant_id: 'tenant-a',
        domain: 'example.invalid',
        policy_id: 'Version2',
        mode: 'enforce',
        mx_patterns: '["mx.example.invalid"]',
        max_age: 86400,
        body,
        is_active: 1,
      },
    ]);

    const response = await handlePublicRequest(
      new Request('https://mta-sts.example.invalid/.well-known/mta-sts.txt'),
      publicEnvironment(database),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'text/plain;charset=utf-8',
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.text()).resolves.toBe(body);
  });

  it('does not let the read fake leak a policy to a different MTA-STS host', async () => {
    const response = await handlePublicRequest(
      new Request('https://mta-sts.other.invalid/.well-known/mta-sts.txt'),
      publicEnvironment(
        readDatabase([
          {
            tenant_id: 'tenant-a',
            domain: 'example.invalid',
            policy_id: 'Version2',
            mode: 'none',
            mx_patterns: '[]',
            max_age: 86400,
            body: 'version: STSv1\r\nmode: none\r\nmax_age: 86400\r\n',
            is_active: 1,
          },
        ]),
      ),
    );

    expect(response.status).toBe(404);
  });

  it('rejects non-default ports before policy lookup', async () => {
    const response = await handlePublicRequest(
      new Request(
        'https://mta-sts.example.invalid:8443/.well-known/mta-sts.txt',
      ),
      publicEnvironment(readDatabase([])),
    );

    expect(response.status).toBe(404);
  });

  it('requires an active owned domain mapping for a stored policy', async () => {
    const inactive: MtaStsPolicyRow & { is_active: 0 } = {
      tenant_id: 'tenant-a',
      domain: 'example.invalid',
      policy_id: 'Version2',
      mode: 'none',
      mx_patterns: '[]',
      max_age: 86400,
      body: 'version: STSv1\r\nmode: none\r\nmax_age: 86400\r\n',
      is_active: 0,
    };
    const response = await handlePublicRequest(
      new Request('https://mta-sts.example.invalid/.well-known/mta-sts.txt'),
      publicEnvironment(readDatabase([inactive])),
    );

    expect(response.status).toBe(404);
  });

  it('only accepts GET and HEAD, with no redirect for a missing policy', async () => {
    const environment = publicEnvironment(readDatabase([]));
    const missing = await handlePublicRequest(
      new Request('https://mta-sts.unknown.invalid/.well-known/mta-sts.txt'),
      environment,
    );
    const post = await handlePublicRequest(
      new Request('https://mta-sts.example.invalid/.well-known/mta-sts.txt', {
        method: 'POST',
      }),
      environment,
    );

    expect(missing.status).toBe(404);
    expect(missing.headers.get('location')).toBeNull();
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
  });

  it('fails closed for an ambiguous tenant mapping or a corrupt stored body', async () => {
    const valid = {
      tenant_id: 'tenant-a',
      domain: 'example.invalid',
      policy_id: 'Version2',
      mode: 'enforce',
      mx_patterns: '["mx.example.invalid"]',
      max_age: 86400,
      body: 'version: STSv1\r\nmode: enforce\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n',
      is_active: 1,
    };
    const ambiguous = await handlePublicRequest(
      new Request('https://mta-sts.example.invalid/.well-known/mta-sts.txt'),
      publicEnvironment(
        readDatabase([valid, { ...valid, tenant_id: 'tenant-b' }]),
      ),
    );
    const corrupt = await handlePublicRequest(
      new Request('https://mta-sts.example.invalid/.well-known/mta-sts.txt'),
      publicEnvironment(readDatabase([{ ...valid, body: 'mode: enforce\n' }])),
    );

    expect(ambiguous.status).toBe(404);
    expect(corrupt.status).toBe(503);
  });

  it('returns headers but no policy body to HEAD requests', async () => {
    const response = await handlePublicRequest(
      new Request('https://mta-sts.example.invalid/.well-known/mta-sts.txt', {
        method: 'HEAD',
      }),
      publicEnvironment(
        readDatabase([
          {
            tenant_id: 'tenant-a',
            domain: 'example.invalid',
            policy_id: 'Version2',
            mode: 'none',
            mx_patterns: '[]',
            max_age: 86400,
            body: 'version: STSv1\r\nmode: none\r\nmax_age: 86400\r\n',
            is_active: 1,
          },
        ]),
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'text/plain;charset=utf-8',
    );
    await expect(response.text()).resolves.toBe('');
  });
});

function readDatabase(
  rows: readonly MtaStsPolicyRow[],
): MtaStsPolicyReadDatabase {
  return {
    prepare() {
      let requestedDomain: unknown;
      return {
        bind(...values: unknown[]) {
          requestedDomain = values[0];
          return this;
        },
        all() {
          return Promise.resolve({
            results: rows.filter(
              (row) => row.domain === requestedDomain && row.is_active === 1,
            ),
          });
        },
      };
    },
  };
}

function publicEnvironment(database: MtaStsPolicyReadDatabase) {
  return {
    ARCHIVE: {
      put: () => Promise.resolve(),
      get: () => Promise.resolve(null),
      delete: () => Promise.resolve(),
    },
    DB: database,
    DEFAULT_TENANT_ID: 'default',
    INGEST_QUEUE: { send: () => Promise.resolve() },
    MAX_RAW_REPORT_BYTES: '64',
    TLSRPT_RATE_LIMITER: { limit: () => Promise.resolve({ success: true }) },
  };
}
