import { describe, expect, it, vi } from 'vitest';

import {
  handleReportImportRequest,
  type ReportImportDependencies,
} from '../../src/api/report-import';
import type { MonitoredDomainStore } from '../../src/data/domains';
import type { ArchiveBucket, ArchiveRawInput } from '../../src/storage/archive';
import type { MonitoredDomainRow } from '../../src/shared/types';

const TOKEN = 'b'.repeat(48);
const OBJECT_KEY =
  'raw/dmarc-aggregate/2026-08-19/01ARZ3NDEKTSV4RRFFQ69G5FAV.xml';
const SHA256 = 'c'.repeat(64);
const RECEIVED_AT = '2026-08-19T12:00:00.000Z';
const AGGREGATE_XML =
  '<feedback><report_metadata/><policy_published/></feedback>';
const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com',
  ACCESS_POLICY_AUD: 'a'.repeat(32),
};

function monitoredDomain(): MonitoredDomainRow {
  return {
    tenant_id: 'tenant-a',
    domain: 'policy.example.invalid',
    added_at: '2026-08-18T00:00:00.000Z',
    ingest_mode: 'central',
    report_token: TOKEN,
    is_active: 1,
  };
}

function domainStore(row: MonitoredDomainRow | null = monitoredDomain()) {
  return {
    list: vi.fn(() => Promise.resolve(row === null ? [] : [row])),
    find: vi.fn(() => Promise.resolve(row)),
    insert: vi.fn(() => Promise.resolve()),
    update: vi.fn(() => Promise.resolve(true)),
    remove: vi.fn(() => Promise.resolve(true)),
    retainedCounts: vi.fn(() =>
      Promise.resolve({ reports: 0, assessmentRuns: 0 }),
    ),
  } satisfies MonitoredDomainStore;
}

function archiveBucket(
  getResult: Awaited<ReturnType<ArchiveBucket['get']>> = null,
) {
  return {
    put: vi.fn(() => Promise.resolve({})),
    get: vi.fn(() => Promise.resolve(getResult)),
    delete: vi.fn(() => Promise.resolve()),
  } satisfies ArchiveBucket;
}

function dependencies(
  overrides: Partial<ReportImportDependencies> = {},
): ReportImportDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: 'user-1' })),
    },
    tenantId: 'tenant-a',
    reportingDomain: 'reports.example.invalid',
    domains: domainStore(),
    archive: archiveBucket(),
    queue: { send: vi.fn(() => Promise.resolve()) },
    maxRawBytes: 1024,
    now: () => new Date(RECEIVED_AT),
    archivePayload: vi.fn(() =>
      Promise.resolve({ r2Key: OBJECT_KEY, sha256: SHA256 }),
    ),
    ...overrides,
  };
}

function importRequest(
  body: BodyInit = AGGREGATE_XML,
  headers: HeadersInit = {
    'content-type': 'application/xml; charset=utf-8',
  },
): Request {
  const requestHeaders = new Headers(headers);
  requestHeaders.set('cf-access-jwt-assertion', 'synthetic-access-token');
  return new Request(
    'https://dashboard.example.invalid/api/v1/reports/import?policyDomain=policy.example.invalid',
    {
      method: 'POST',
      headers: requestHeaders,
      body,
    },
  );
}

async function dataOf(response: Response): Promise<Record<string, unknown>> {
  const body: { data: Record<string, unknown> } = await response.json();
  return body.data;
}

describe('operator report import API', () => {
  it('authenticates before reading the body or touching storage', async () => {
    const domains = domainStore();
    const request = new Request(
      'https://dashboard.example.invalid/api/v1/reports/import?policyDomain=policy.example.invalid',
      {
        method: 'POST',
        headers: { 'content-type': 'application/xml' },
        body: AGGREGATE_XML,
      },
    );
    const response = await handleReportImportRequest(
      request,
      dependencies({ domains }),
    );

    expect(response.status).toBe(401);
    expect(domains.find).not.toHaveBeenCalled();
  });

  it('archives first with sentinel metadata and then queues an unchanged IngestMessage', async () => {
    const order: string[] = [];
    const archiveInputs: ArchiveRawInput[] = [];
    const archivePayload = vi.fn((input: ArchiveRawInput) => {
      order.push('archive');
      archiveInputs.push(input);
      return Promise.resolve({ r2Key: OBJECT_KEY, sha256: SHA256 });
    });
    const send = vi.fn(() => {
      order.push('queue');
      return Promise.resolve();
    });
    const response = await handleReportImportRequest(
      importRequest(),
      dependencies({ archivePayload, queue: { send } }),
    );

    expect(response.status).toBe(202);
    expect(order).toEqual(['archive', 'queue']);
    const input = archiveInputs[0];
    expect(input).toMatchObject({
      reportType: 'dmarc-aggregate',
      receivedAt: RECEIVED_AT,
      extension: 'xml',
      envelopeFrom: 'operator-upload@invalid',
      envelopeTo: `${TOKEN}@reports.example.invalid`,
      messageId: null,
      rawSize: AGGREGATE_XML.length,
    });
    expect(send).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      r2Key: OBJECT_KEY,
      reportTypeHint: 'dmarc-aggregate',
      envelopeFrom: 'operator-upload@invalid',
      envelopeTo: `${TOKEN}@reports.example.invalid`,
      messageId: null,
      receivedAt: RECEIVED_AT,
      rawSize: AGGREGATE_XML.length,
      sha256: SHA256,
    });
    expect(await dataOf(response)).toEqual({
      import: {
        source: 'operator-upload',
        objectKey: OBJECT_KEY,
        detectedFormat: 'dmarc-aggregate',
        rawSize: AGGREGATE_XML.length,
        sha256: SHA256,
        queued: true,
        rejectedReason: null,
      },
    });
  });

  it('returns a recoverable queued false outcome when enqueue fails after archive', async () => {
    const response = await handleReportImportRequest(
      importRequest(),
      dependencies({
        queue: {
          send: vi.fn(() => Promise.reject(new Error('queue unavailable'))),
        },
      }),
    );

    expect(response.status).toBe(202);
    const data = (await dataOf(response)) as {
      import: { queued: boolean; rejectedReason: string | null };
    };
    expect(data.import.queued).toBe(false);
    expect(data.import.rejectedReason).toBeTruthy();
  });

  it('rejects an inactive or unmonitored domain before archive writes', async () => {
    const archivePayload = vi.fn(() =>
      Promise.resolve({ r2Key: OBJECT_KEY, sha256: SHA256 }),
    );
    const response = await handleReportImportRequest(
      importRequest(),
      dependencies({ domains: domainStore(null), archivePayload }),
    );

    expect(response.status).toBe(400);
    expect(archivePayload).not.toHaveBeenCalled();
  });

  it('rejects declared and actual over-limit bodies before archive writes', async () => {
    const archivePayload = vi.fn(() =>
      Promise.resolve({ r2Key: OBJECT_KEY, sha256: SHA256 }),
    );
    const declared = await handleReportImportRequest(
      importRequest('tiny', {
        'content-type': 'application/xml',
        'content-length': '1025',
      }),
      dependencies({ archivePayload }),
    );
    const actual = await handleReportImportRequest(
      importRequest('x'.repeat(1025)),
      dependencies({ archivePayload }),
    );

    expect(declared.status).toBe(400);
    expect(actual.status).toBe(400);
    expect(archivePayload).not.toHaveBeenCalled();
  });
});

describe('archive reprocess API', () => {
  it('reconstructs the queue message from metadata without writing or reading the body', async () => {
    const getReader = vi.fn();
    const archive = archiveBucket({
      body: { getReader } as unknown as ReadableStream<Uint8Array>,
      customMetadata: {
        'envelope-from': 'operator-upload@invalid',
        'envelope-to': `${TOKEN}@reports.example.invalid`,
        'message-id': '',
        'received-at': RECEIVED_AT,
        'raw-size': '11',
        sha256: SHA256,
      },
    });
    const send = vi.fn(() => Promise.resolve());
    const response = await handleReportImportRequest(
      new Request(
        'https://dashboard.example.invalid/api/v1/reports/reprocess',
        {
          method: 'POST',
          headers: {
            'cf-access-jwt-assertion': 'synthetic-access-token',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ objectKey: OBJECT_KEY }),
        },
      ),
      dependencies({ archive, queue: { send } }),
    );

    expect(response.status).toBe(202);
    expect(archive.put).not.toHaveBeenCalled();
    expect(archive.delete).not.toHaveBeenCalled();
    expect(getReader).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      r2Key: OBJECT_KEY,
      reportTypeHint: 'dmarc-aggregate',
      envelopeFrom: 'operator-upload@invalid',
      envelopeTo: `${TOKEN}@reports.example.invalid`,
      messageId: null,
      receivedAt: RECEIVED_AT,
      rawSize: 11,
      sha256: SHA256,
    });
  });

  it('rejects malformed and absent keys before any body is read', async () => {
    const archive = archiveBucket(null);
    const requestFor = (objectKey: string) =>
      new Request(
        'https://dashboard.example.invalid/api/v1/reports/reprocess',
        {
          method: 'POST',
          headers: {
            'cf-access-jwt-assertion': 'synthetic-access-token',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ objectKey }),
        },
      );

    const malformed = await handleReportImportRequest(
      requestFor('../private'),
      dependencies({ archive }),
    );
    const absent = await handleReportImportRequest(
      requestFor(OBJECT_KEY),
      dependencies({ archive }),
    );

    expect(malformed.status).toBe(400);
    expect(absent.status).toBe(404);
    expect(archive.get).toHaveBeenCalledTimes(1);
  });

  it('returns the stable error envelope when the archive lookup fails', async () => {
    const archive = archiveBucket();
    archive.get.mockRejectedValueOnce(new Error('R2 unavailable'));
    const response = await handleReportImportRequest(
      new Request(
        'https://dashboard.example.invalid/api/v1/reports/reprocess',
        {
          method: 'POST',
          headers: {
            'cf-access-jwt-assertion': 'synthetic-access-token',
            'content-type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({ objectKey: OBJECT_KEY }),
        },
      ),
      dependencies({ archive }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      status: 'error',
      error: { code: 'internal-error' },
    });
  });
});
