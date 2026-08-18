import { describe, expect, it, vi } from 'vitest';

import {
  handleDataExport,
  type ExportHandlerDependencies,
  type ExportRepository,
  type ExportRow,
} from '../../src/api/export';

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com',
  ACCESS_POLICY_AUD: 'a'.repeat(32),
};

function authenticatedRequest(query: string, method = 'GET'): Request {
  return new Request(
    `https://dashboard.example.invalid/api/v1/export?${query}`,
    {
      method,
      headers: { 'cf-access-jwt-assertion': 'synthetic-access-token' },
    },
  );
}

function asyncRows(rows: readonly ExportRow[]): AsyncIterable<ExportRow> {
  return {
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        next(): Promise<IteratorResult<ExportRow>> {
          const row = rows[index];
          index += 1;
          return Promise.resolve(
            row === undefined
              ? { done: true, value: undefined }
              : { done: false, value: row },
          );
        },
      };
    },
  };
}

function harness(rows: readonly ExportRow[] = []) {
  const streamExportRows = vi.fn<ExportRepository['streamExportRows']>(() =>
    Promise.resolve(asyncRows(rows)),
  );
  return {
    repository: { streamExportRows },
    streamExportRows,
  };
}

function dependencies(
  repository: ExportRepository = harness().repository,
  tenantId = 'tenant-a',
): ExportHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: 'user-1' })),
    },
    tenantId,
    exports: repository,
  };
}

const reportRow = {
  id: 41,
  report_type: 'dmarc-aggregate',
  reporter_org: 'Reporter',
  reporter_email: 'reports@example.invalid',
  external_report_id: 'external-41',
  policy_domain: 'example.invalid',
  period_start: 1_787_011_200,
  period_end: 1_787_097_600,
  r2_key: 'tenant-a/reports/41',
  schema_generation: 'rfc9990',
  received_at: '2026-08-18T00:00:00.000Z',
  record_count: 3,
} as const;

const sourceRow = {
  ip: '192.0.2.41',
  ptr: 'mail.example.invalid',
  fcrdns_ok: 1,
  asn: 64_496,
  as_org: 'Example Network',
  provider_key: null,
  classification: 'known',
  first_seen: '2026-08-17T00:00:00.000Z',
  last_seen: '2026-08-18T00:00:00.000Z',
} as const;

const findingRow = {
  assessment_run_id: 17,
  check_id: 'dmarc-policy',
  status: 'fail',
  severity: 'critical',
  observed: 'none',
  expected: 'reject',
  detail: null,
} as const;

describe('authenticated data export formats', () => {
  it.each([
    ['reports', 'csv', reportRow, 'text/csv; charset=utf-8'],
    ['reports', 'json', reportRow, 'application/json; charset=utf-8'],
    ['sources', 'csv', sourceRow, 'text/csv; charset=utf-8'],
    ['sources', 'json', sourceRow, 'application/json; charset=utf-8'],
    ['findings', 'csv', findingRow, 'text/csv; charset=utf-8'],
    ['findings', 'json', findingRow, 'application/json; charset=utf-8'],
  ] as const)(
    'streams %s as %s',
    async (resource, format, row, expectedContentType) => {
      const repository = harness([row]);
      const response = await handleDataExport(
        authenticatedRequest(`resource=${resource}&format=${format}`),
        dependencies(repository.repository),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe(expectedContentType);
      expect(response.headers.get('content-disposition')).toBe(
        `attachment; filename="${resource}.${format}"`,
      );
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).toContain(String(Object.values(row)[0]));
    },
  );

  it('frames multiple and empty JSON exports as valid arrays', async () => {
    const populated = harness([findingRow, { ...findingRow, check_id: 'spf' }]);
    const populatedResponse = await handleDataExport(
      authenticatedRequest('resource=findings&format=json'),
      dependencies(populated.repository),
    );
    const emptyResponse = await handleDataExport(
      authenticatedRequest('resource=findings&format=json'),
      dependencies(harness().repository),
    );

    expect(await populatedResponse.json()).toEqual([
      findingRow,
      { ...findingRow, check_id: 'spf' },
    ]);
    expect(await emptyResponse.text()).toBe('[]');
  });

  it('emits a CSV header for an empty export and safely escapes cells', async () => {
    const escapedSource = {
      ...sourceRow,
      ptr: 'mail, "quoted"\nline',
      as_org: '=1+1',
      provider_key: '@command',
      classification: null,
    };
    const populatedResponse = await handleDataExport(
      authenticatedRequest('resource=sources&format=csv'),
      dependencies(harness([escapedSource]).repository),
    );
    const emptyResponse = await handleDataExport(
      authenticatedRequest('resource=sources&format=csv'),
      dependencies(harness().repository),
    );

    expect(await populatedResponse.text()).toBe(
      'ip,ptr,fcrdns_ok,asn,as_org,provider_key,classification,first_seen,last_seen\n' +
        '192.0.2.41,"mail, ""quoted""\nline",1,64496,\'=1+1,\'@command,,2026-08-17T00:00:00.000Z,2026-08-18T00:00:00.000Z\n',
    );
    expect(await emptyResponse.text()).toBe(
      'ip,ptr,fcrdns_ok,asn,as_org,provider_key,classification,first_seen,last_seen\n',
    );
  });
});

describe('data export validation and boundaries', () => {
  it('authenticates before validating input or accessing the repository', async () => {
    const repository = harness();
    const response = await handleDataExport(
      new Request('https://dashboard.example.invalid/api/v1/export?unknown=x'),
      dependencies(repository.repository),
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      apiVersion: 'v1',
      status: 'error',
      error: { code: 'authentication-required', message: 'Access denied' },
    });
    expect(repository.streamExportRows).not.toHaveBeenCalled();
  });

  it('authenticates before reporting a missing export repository', async () => {
    const configured = dependencies();
    const missingRepository: ExportHandlerDependencies = {
      accessEnvironment: configured.accessEnvironment,
      accessVerification: configured.accessVerification,
      tenantId: configured.tenantId,
    };
    const unauthenticated = await handleDataExport(
      new Request(
        'https://dashboard.example.invalid/api/v1/export?resource=reports&format=json',
      ),
      missingRepository,
    );
    const authenticated = await handleDataExport(
      authenticatedRequest('resource=reports&format=json'),
      missingRepository,
    );

    expect(unauthenticated.status).toBe(401);
    expect(authenticated.status).toBe(500);
    await expect(authenticated.json()).resolves.toMatchObject({
      error: { code: 'configuration-error' },
    });
  });

  it.each([
    'format=csv',
    'resource=reports',
    'resource=events&format=csv',
    'resource=reports&format=xml',
    'resource=reports&resource=sources&format=csv',
    'resource=reports&format=csv&format=json',
    'resource=reports&format=csv&unknown=value',
    'resource=reports&format=csv&policyDomain=not%20a%20domain',
    'resource=reports&format=csv&from=2026-02-30',
    'resource=reports&format=csv&from=2026-08-19&to=2026-08-18',
    'resource=reports&format=csv&limit=0',
    'resource=reports&format=csv&limit=100001',
    'resource=reports&format=csv&status=fail',
    'resource=findings&format=csv&status=unknown',
    'resource=findings&format=csv&severity=low',
  ])('rejects malformed or unsupported query input: %s', async (query) => {
    const repository = harness();
    const response = await handleDataExport(
      authenticatedRequest(query),
      dependencies(repository.repository),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      apiVersion: 'v1',
      status: 'error',
      error: { code: 'invalid-request', message: 'Request input is invalid' },
    });
    expect(repository.streamExportRows).not.toHaveBeenCalled();
  });

  it('rejects unsupported methods and a body on GET without repository access', async () => {
    const repository = harness();
    const methodResponse = await handleDataExport(
      authenticatedRequest('resource=reports&format=csv', 'POST'),
      dependencies(repository.repository),
    );
    const bodyRequest = new Request(
      'https://dashboard.example.invalid/api/v1/export?resource=reports&format=csv',
      {
        method: 'POST',
        headers: { 'cf-access-jwt-assertion': 'synthetic-access-token' },
        body: 'not-consumed',
      },
    );
    Object.defineProperty(bodyRequest, 'method', { value: 'GET' });
    const bodyResponse = await handleDataExport(
      bodyRequest,
      dependencies(repository.repository),
    );

    expect(methodResponse.status).toBe(405);
    expect(methodResponse.headers.get('allow')).toBe('GET');
    expect(bodyResponse.status).toBe(400);
    expect(repository.streamExportRows).not.toHaveBeenCalled();
  });

  it('passes the tenant and typed filters unchanged to the repository', async () => {
    const repository = harness();
    const response = await handleDataExport(
      authenticatedRequest(
        'resource=findings&format=json&policyDomain=Example.Invalid&from=2026-08-17&to=2026-08-18T12%3A30%3A00.1Z&status=fail&severity=critical&limit=2500',
      ),
      dependencies(repository.repository),
    );

    expect(response.status).toBe(200);
    expect(repository.streamExportRows).toHaveBeenCalledWith('tenant-a', {
      resource: 'findings',
      format: 'json',
      policyDomain: 'example.invalid',
      from: '2026-08-17',
      to: '2026-08-18T12:30:00.1Z',
      status: 'fail',
      severity: 'critical',
      limit: 2500,
    });
  });

  it('requires a configured tenant before repository access', async () => {
    const repository = harness();
    const response = await handleDataExport(
      authenticatedRequest('resource=reports&format=json'),
      dependencies(repository.repository, '  '),
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      status: 'error',
      error: { code: 'internal-error', message: 'Internal server error' },
    });
    expect(repository.streamExportRows).not.toHaveBeenCalled();
  });

  it('returns before consuming repository rows', async () => {
    let handlerReturned = false;
    let yielded = false;
    const repository: ExportRepository = {
      streamExportRows: vi.fn(() =>
        Promise.resolve({
          [Symbol.asyncIterator]() {
            return {
              next(): Promise<IteratorResult<ExportRow>> {
                if (!handlerReturned) {
                  return Promise.reject(
                    new Error(
                      'rows were consumed before the response returned',
                    ),
                  );
                }
                if (yielded) {
                  return Promise.resolve({ done: true, value: undefined });
                }
                yielded = true;
                return Promise.resolve({ done: false, value: reportRow });
              },
            };
          },
        }),
      ),
    };

    const response = await handleDataExport(
      authenticatedRequest('resource=reports&format=json'),
      dependencies(repository),
    );
    handlerReturned = true;

    expect(await response.json()).toEqual([reportRow]);
  });

  it('sanitizes repository setup failures', async () => {
    const repository: ExportRepository = {
      streamExportRows: vi.fn(() =>
        Promise.reject(new Error('sensitive storage failure')),
      ),
    };
    const response = await handleDataExport(
      authenticatedRequest('resource=reports&format=json'),
      dependencies(repository),
    );
    const text = await response.text();

    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({
      apiVersion: 'v1',
      status: 'error',
      error: { code: 'internal-error', message: 'Internal server error' },
    });
    expect(text).not.toContain('sensitive storage failure');
  });
});
