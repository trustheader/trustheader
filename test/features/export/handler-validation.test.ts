import { describe, expect, it, vi } from 'vitest';

import {
  handleDataExport,
  type ExportHandlerDependencies,
  type ExportRepository,
} from '../../../src/api/export';

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com',
  ACCESS_POLICY_AUD: 'a'.repeat(32),
};

function request(query: string, method = 'GET'): Request {
  return new Request(
    `https://dashboard.example.invalid/api/v1/export?${query}`,
    {
      method,
      headers: { 'cf-access-jwt-assertion': 'synthetic-access-token' },
    },
  );
}

function dependencies(exports?: ExportRepository): ExportHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: 'user-1' })),
    },
    tenantId: 'tenant-a',
    ...(exports === undefined ? {} : { exports }),
  };
}

describe('export handler validation ordering', () => {
  it('validates method, body, and query before reporting missing wiring', async () => {
    const bodyRequest = new Request(
      'https://dashboard.example.invalid/api/v1/export?resource=reports&format=json',
      {
        method: 'POST',
        headers: {
          'cf-access-jwt-assertion': 'synthetic-access-token',
        },
        body: 'not-consumed',
      },
    );
    Object.defineProperty(bodyRequest, 'method', { value: 'GET' });

    const methodResponse = await handleDataExport(
      request('resource=reports&format=json', 'POST'),
      dependencies(),
    );
    const bodyResponse = await handleDataExport(bodyRequest, dependencies());
    const queryResponse = await handleDataExport(
      request('resource=reports&format=json&unknown=value'),
      dependencies(),
    );
    const wiringResponse = await handleDataExport(
      request('resource=reports&format=json'),
      dependencies(),
    );

    expect(methodResponse.status).toBe(405);
    expect(methodResponse.headers.get('allow')).toBe('GET');
    expect(bodyResponse.status).toBe(400);
    expect(queryResponse.status).toBe(400);
    expect(wiringResponse.status).toBe(500);
    await expect(wiringResponse.json()).resolves.toMatchObject({
      error: { code: 'configuration-error' },
    });
  });

  it('treats a date-only upper bound as the end of that UTC day', async () => {
    const streamExportRows = vi.fn<ExportRepository['streamExportRows']>(() =>
      Promise.resolve({
        async *[Symbol.asyncIterator]() {
          // Empty result.
        },
      }),
    );
    const response = await handleDataExport(
      request(
        'resource=reports&format=json&from=2026-08-18T12%3A00%3A00Z&to=2026-08-18',
      ),
      dependencies({ streamExportRows }),
    );

    expect(response.status).toBe(200);
    expect(streamExportRows).toHaveBeenCalledWith('tenant-a', {
      resource: 'reports',
      format: 'json',
      from: '2026-08-18T12:00:00Z',
      to: '2026-08-18',
      limit: 10_000,
    });
    await expect(response.json()).resolves.toEqual([]);
  });
});
