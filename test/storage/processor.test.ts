import { expect, it, vi } from 'vitest';

import { createLogger } from '../../src/shared/logging';
import { processIngestBatch } from '../../src/storage/processor';

it('stores one row when the same logical queue message is delivered twice', async () => {
  const rows = new Set<string>();
  const store = {
    store(message: { r2Key: string }): Promise<'stored' | 'duplicate'> {
      const outcome = rows.has(message.r2Key) ? 'duplicate' : 'stored';
      rows.add(message.r2Key);
      return Promise.resolve(outcome);
    },
  };
  const body = {
    tenantId: 'default',
    r2Key: 'raw/unknown/2026-08-17/01K2ABCDEF0123456789ABCDEF.eml',
    reportTypeHint: 'unknown' as const,
    envelopeFrom: 'sender@example.invalid',
    envelopeTo: 'recipient@example.invalid',
    messageId: null,
    receivedAt: '2026-08-17T12:34:56.000Z',
    rawSize: 3,
    sha256: 'a'.repeat(64),
  };
  const first = { messages: [{ body }], ackAll: vi.fn(), retryAll: vi.fn() };
  const replay = { messages: [{ body }], ackAll: vi.fn(), retryAll: vi.fn() };
  const logs: string[] = [];
  const logger = createLogger('processor', {
    log(message): void {
      logs.push(message);
    },
    warn(message): void {
      logs.push(message);
    },
    error(message): void {
      logs.push(message);
    },
  });

  await processIngestBatch(first, store, logger);
  await processIngestBatch(replay, store, logger);

  expect(rows).toHaveLength(1);
  expect(first.ackAll).toHaveBeenCalledOnce();
  expect(replay.ackAll).toHaveBeenCalledOnce();
  expect(
    logs.map((message) => {
      const record = parseLog(message);
      return [record.event, record.outcome];
    }),
  ).toEqual([
    ['queue-message-received', 'accepted'],
    ['storage-write-complete', 'stored'],
    ['queue-message-received', 'accepted'],
    ['storage-write-complete', 'duplicate'],
  ]);
});

it('retries an entire failed batch without acknowledging it', async () => {
  const error = new Error('storage unavailable');
  const batch = {
    messages: [{ body: messageBody() }],
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  };
  const store = {
    store(): Promise<'stored' | 'duplicate'> {
      return Promise.reject(error);
    },
  };

  await expect(processIngestBatch(batch, store)).rejects.toThrow(error);

  expect(batch.retryAll).toHaveBeenCalledOnce();
  expect(batch.ackAll).not.toHaveBeenCalled();
});

function messageBody() {
  return {
    tenantId: 'default',
    r2Key: 'raw/unknown/2026-08-17/01K2ABCDEF0123456789ABCDEF.eml',
    reportTypeHint: 'unknown' as const,
    envelopeFrom: 'sender@example.invalid',
    envelopeTo: 'recipient@example.invalid',
    messageId: null,
    receivedAt: '2026-08-17T12:34:56.000Z',
    rawSize: 3,
    sha256: 'a'.repeat(64),
  };
}

function parseLog(message: string): { event: string; outcome: string } {
  const value = JSON.parse(message) as unknown;
  if (
    !isRecord(value) ||
    typeof value.event !== 'string' ||
    typeof value.outcome !== 'string'
  ) {
    throw new Error('log record did not match the structured logging shape');
  }
  return { event: value.event, outcome: value.outcome };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
