import { describe, expect, it, vi } from 'vitest';

import type { IngestAddressDirectory } from '../../src/ingest/addressing';
import type { IngestMessage } from '../../src/shared/types';
import { PermanentQueueFailure } from '../../src/storage/queue-consumer';
import { createRecipientResolvingProcessor } from '../../src/storage/recipient-resolver';

const token = '000102030405060708090a0b0c0d0e0f1011121314151617';
const message: IngestMessage = {
  tenantId: 'default',
  r2Key: 'raw/01ARZ3NDEKTSV4RRFFQ69G5FAV/report.eml',
  reportTypeHint: 'unknown',
  envelopeFrom: 'reporter@example.invalid',
  envelopeTo: `${token}@reports.example.invalid`,
  messageId: null,
  receivedAt: '2026-08-20T00:00:00.000Z',
  rawSize: 42,
  sha256: 'a'.repeat(64),
  recipientIdentity: {
    kind: 'central-token',
    reportToken: token,
    recipientDomain: 'reports.example.invalid',
  },
};

describe('processor recipient resolution boundary', () => {
  it('uses the directory tenant before processing the archived report', async () => {
    const process = vi.fn(() => Promise.resolve());
    const processor = createRecipientResolvingProcessor({
      processor: { process },
      directory: directory({
        status: 'resolved',
        tenantId: 'tenant-a',
        policyDomain: 'policy.example.invalid',
        ingestMode: 'central',
      }),
      reportingDomain: 'reports.example.invalid',
    });

    await processor.process(message, 2);

    expect(process).toHaveBeenCalledWith(
      { ...message, tenantId: 'tenant-a' },
      2,
    );
  });

  it('keeps directory unavailability retryable', async () => {
    const processor = createRecipientResolvingProcessor({
      processor: { process: vi.fn() },
      directory: directory({ status: 'unavailable', detail: 'D1 unavailable' }),
      reportingDomain: 'reports.example.invalid',
    });

    await expect(processor.process(message, 1)).rejects.toThrow(
      'D1 unavailable',
    );
  });

  it.each(['unknown', 'inactive', 'removed', 'ambiguous'] as const)(
    'dead-letters the permanent %s directory outcome',
    async (status) => {
      const processor = createRecipientResolvingProcessor({
        processor: { process: vi.fn() },
        directory: directory({ status }),
        reportingDomain: 'reports.example.invalid',
      });

      let failure: unknown;
      try {
        await processor.process(message, 1);
      } catch (error: unknown) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(PermanentQueueFailure);
      expect(failure).toMatchObject({ code: `ingest-recipient-${status}` });
    },
  );
});

function directory(
  result: Awaited<ReturnType<IngestAddressDirectory['resolve']>>,
): IngestAddressDirectory {
  return { resolve: () => Promise.resolve(result) };
}
