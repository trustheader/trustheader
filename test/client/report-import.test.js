import { describe, expect, it, vi } from 'vitest';

import {
  contentTypeForReportFile,
  importReportFile,
  reprocessArchivedReport,
} from '../../src/client/product-surfaces.jsx';

describe('report import client', () => {
  it('submits raw bytes for the selected policy domain and preserves ImportOutcome', async () => {
    const file = { name: 'aggregate.xml', type: '', size: 14 };
    const outcome = {
      source: 'operator-upload',
      objectKey:
        'raw/dmarc-aggregate/2026-08-19/01K00000000000000000000000.xml',
      detectedFormat: 'dmarc-aggregate',
      rawSize: 14,
      sha256: 'a'.repeat(64),
      queued: true,
      rejectedReason: null,
    };
    const request = vi.fn().mockResolvedValue(
      new globalThis.Response(
        JSON.stringify({ status: 'ok', data: { import: outcome } }),
        {
          status: 202,
          headers: { 'content-type': 'application/json' },
        },
      ),
    );

    await expect(
      importReportFile('policy.example.invalid', file, request),
    ).resolves.toEqual(outcome);
    expect(request).toHaveBeenCalledWith(
      '/api/v1/reports/import?policyDomain=policy.example.invalid',
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/xml',
        },
        body: file,
      },
    );
  });

  it('uses supported browser media types and transport-only extension fallbacks', () => {
    expect(
      contentTypeForReportFile({
        name: 'saved-message.bin',
        type: 'message/rfc822',
      }),
    ).toBe('message/rfc822');
    expect(contentTypeForReportFile({ name: 'aggregate.XML', type: '' })).toBe(
      'application/xml',
    );
    expect(
      contentTypeForReportFile({ name: 'report.txt', type: 'text/plain' }),
    ).toBeNull();
  });

  it('returns the API rejection reason for one file without changing the wire shape', async () => {
    const request = vi.fn().mockResolvedValue(
      new globalThis.Response(
        JSON.stringify({
          status: 'error',
          error: {
            code: 'invalid-request',
            message: 'Report body is too large.',
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
    );

    await expect(
      importReportFile(
        'policy.example.invalid',
        { name: 'large.json', type: 'application/json', size: 99 },
        request,
      ),
    ).rejects.toThrow('Report body is too large.');
  });

  it('rejects malformed success data instead of inventing outcome fields', async () => {
    const request = vi.fn().mockResolvedValue(
      new globalThis.Response(
        JSON.stringify({ status: 'ok', data: { import: {} } }),
        {
          status: 202,
          headers: { 'content-type': 'application/json' },
        },
      ),
    );

    await expect(
      importReportFile(
        'policy.example.invalid',
        { name: 'report.json', type: 'application/json', size: 10 },
        request,
      ),
    ).rejects.toThrow('The import response was invalid.');
  });

  it('reprocesses an existing archive key with the frozen JSON body', async () => {
    const objectKey =
      'raw/dmarc-aggregate/2026-08-19/01K00000000000000000000000.xml';
    const outcome = {
      source: 'archive-reprocess',
      objectKey,
      detectedFormat: 'dmarc-aggregate',
      rawSize: 14,
      sha256: 'c'.repeat(64),
      queued: true,
      rejectedReason: null,
    };
    const request = vi
      .fn()
      .mockResolvedValue(
        new globalThis.Response(
          JSON.stringify({ status: 'ok', data: { import: outcome } }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        ),
      );

    await expect(reprocessArchivedReport(objectKey, request)).resolves.toEqual(
      outcome,
    );
    expect(request).toHaveBeenCalledWith('/api/v1/reports/reprocess', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ objectKey }),
    });
  });
});
