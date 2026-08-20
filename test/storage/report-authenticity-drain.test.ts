import { describe, expect, it, vi } from 'vitest';

import { drainPendingAuthenticityReplays } from '../../src/storage/report-authenticity';
import type {
  ReportDatabase,
  SqlCommand,
} from '../../src/storage/report-writer';

describe('scheduled authenticity replay drain', () => {
  it('attempts every bounded pending row and leaves failed enqueue rows durable', async () => {
    const all = vi.fn((command: SqlCommand) => {
      expect(command.sql).toContain("replay.state = 'pending'");
      expect(command.sql).toContain(
        "authenticity_effective_disposition = 'include'",
      );
      expect(command.params).toEqual([32]);
      return Promise.resolve([
        {
          tenant_id: 'tenant-a',
          report_id: 1,
          r2_key: 'raw/dmarc-aggregate/2026-08-20/first.xml',
          report_type: 'dmarc-aggregate',
        },
        {
          tenant_id: 'tenant-b',
          report_id: 2,
          r2_key: 'raw/dmarc-aggregate/2026-08-20/second.xml',
          report_type: 'dmarc-aggregate',
        },
      ]);
    });
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(
      () => Promise.resolve(),
    );
    const database: ReportDatabase = {
      first: () => Promise.resolve(null),
      all<T>(command: SqlCommand): Promise<readonly T[]> {
        return all(command) as unknown as Promise<readonly T[]>;
      },
      batch,
    };
    const enqueue = vi
      .fn<(reference: { readonly tenantId: string }) => Promise<void>>()
      .mockRejectedValueOnce(new Error('queue unavailable'))
      .mockResolvedValueOnce();

    await expect(
      drainPendingAuthenticityReplays(database, enqueue),
    ).rejects.toThrow(
      'failed to enqueue 1 row(s) and failed to record 0 attempt(s)',
    );

    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(batch).toHaveBeenCalledTimes(2);
    expect(
      batch.mock.calls.map(([commands]) => commands[0]?.params.slice(1)),
    ).toEqual([
      ['tenant-a', 1],
      ['tenant-b', 2],
    ]);
    for (const [commands] of batch.mock.calls) {
      expect(commands[0]?.sql).toContain("state = 'pending'");
    }
  });

  it('continues draining after an attempt-marking failure and reports the summary', async () => {
    const all = vi.fn<(command: SqlCommand) => Promise<readonly unknown[]>>(
      () =>
        Promise.resolve([
          {
            tenant_id: 'tenant-a',
            report_id: 1,
            r2_key: 'raw/dmarc-aggregate/2026-08-20/first.xml',
            report_type: 'dmarc-aggregate',
          },
          {
            tenant_id: 'tenant-b',
            report_id: 2,
            r2_key: 'raw/dmarc-aggregate/2026-08-20/second.xml',
            report_type: 'dmarc-aggregate',
          },
        ]),
    );
    const batch = vi
      .fn<(commands: readonly SqlCommand[]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('D1 unavailable'))
      .mockResolvedValueOnce();
    const database: ReportDatabase = {
      first: () => Promise.resolve(null),
      all<T>(command: SqlCommand): Promise<readonly T[]> {
        return all(command) as unknown as Promise<readonly T[]>;
      },
      batch,
    };
    const enqueue = vi
      .fn<(reference: { readonly tenantId: string }) => Promise<void>>()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error('queue unavailable'));

    await expect(
      drainPendingAuthenticityReplays(database, enqueue),
    ).rejects.toThrow(
      'failed to enqueue 1 row(s) and failed to record 1 attempt(s)',
    );

    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(batch).toHaveBeenCalledTimes(2);
  });
});
