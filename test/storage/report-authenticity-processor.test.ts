import { describe, expect, it, vi } from 'vitest';

import {
  createArchivedReportProcessor,
  type EmailRoutingActivitySource,
} from '../../src/storage/report-processor';
import type {
  ReportDatabase,
  SqlCommand,
} from '../../src/storage/report-writer';
import type { TriageDatabase } from '../../src/storage/triage';

describe('report authenticity processor integration', () => {
  it.each([undefined, 'smtp'] as const)(
    'does not trust a forged operator envelope sentinel when ingestOrigin is %s',
    async (ingestOrigin) => {
      const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(
        () => Promise.resolve(),
      );
      const processor = processorWithoutActivity(batch);

      await processor.process(
        {
          ...message(),
          envelopeFrom: 'operator-upload@invalid',
          ...(ingestOrigin === undefined ? {} : { ingestOrigin }),
        },
        1,
      );

      const commands = batch.mock.calls[0]?.[0] ?? [];
      const reportInsert = commands.find((command) =>
        command.sql.includes('INSERT INTO report'),
      );
      expect(reportInsert?.params.slice(-7)).toEqual([
        null,
        null,
        null,
        50,
        1,
        0,
        'include',
      ]);
    },
  );

  it('uses trusted ingestOrigin for operator-upload provenance', async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(
      () => Promise.resolve(),
    );
    const processor = processorWithoutActivity(batch);

    await processor.process(
      {
        ...message(),
        ingestOrigin: 'operator-upload',
        envelopeFrom: 'forged-sender@example.invalid',
      },
      1,
    );

    const commands = batch.mock.calls[0]?.[0] ?? [];
    const reportInsert = commands.find((command) =>
      command.sql.includes('INSERT INTO report'),
    );
    expect(reportInsert?.params.slice(-7)).toEqual([
      'operator-upload',
      '2026-08-20T00:00:00.000Z',
      null,
      50,
      1,
      0,
      'include',
    ]);
  });

  it('does not enrich sources retained from a report excluded by sender authentication', async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(
      () => Promise.resolve(),
    );
    const enrichSource = vi.fn(() => Promise.resolve());
    const writeDataPoint = vi.fn();
    const processor = createArchivedReportProcessor({
      archive: archiveWith(aggregateXml()),
      reports: reportDatabase(batch),
      triage: triageDatabase(),
      analytics: { writeDataPoint },
      rollupBudgetFactory: () => ({ remaining: 250 }),
      maxDecompressedBytes: 1024 * 1024,
      emailRoutingActivity: {
        lookup: () =>
          Promise.resolve({
            status: 'available' as const,
            records: [
              {
                eventId: 'activity-failed-auth',
                envelopeFrom: 'bounce@receiver.example.invalid',
                envelopeTo: 'token@reports.example.invalid',
                messageId: '<report@receiver.example.invalid>',
                observedAt: '2026-08-20T00:00:30.000Z',
                senderAuthentication: 'fail' as const,
                spfAligned: false,
                dkimAligned: false,
              },
            ],
          }),
      },
      enrichSource,
      now: () => new Date('2026-08-20T00:01:00.000Z'),
    });

    await processor.process(message(), 1);

    expect(writeDataPoint).not.toHaveBeenCalled();
    expect(enrichSource).not.toHaveBeenCalled();
    const reportInsert = batch.mock.calls[0]?.[0].find((command) =>
      command.sql.includes('INSERT INTO report'),
    );
    expect(reportInsert?.params.at(-1)).toBe('exclude');
  });

  it('atomically claims a pending include before concurrent deliveries can write it', async () => {
    const replay = replayReportDatabase([replayPoint('192.0.2.1', 100)]);
    const analyticsPoints: unknown[] = [];
    const lookup = vi.fn(() =>
      Promise.resolve({ status: 'unavailable' as const }),
    );
    const activity = { lookup };
    const processor = createArchivedReportProcessor({
      archive: archiveWith(aggregateXml()),
      reports: replay.database,
      triage: triageDatabase(),
      analytics: {
        writeDataPoint(point): void {
          analyticsPoints.push(point);
        },
      },
      rollupBudgetFactory: () => ({ remaining: 250 }),
      maxDecompressedBytes: 1024 * 1024,
      emailRoutingActivity: activity,
      now: () => new Date('2026-08-20T00:01:00.000Z'),
    });

    await Promise.all([
      processor.process(message(), 1),
      processor.process(message(), 2),
    ]);

    expect(lookup).not.toHaveBeenCalled();
    expect(analyticsPoints).toHaveLength(1);
    expect(analyticsPoints[0]).toMatchObject({
      blobs: [
        'dmarc-aggregate',
        'example.invalid',
        '192.0.2.1',
        'reject',
        'pass',
        'fail',
        'Synthetic Reporter',
        '',
      ],
      doubles: [100],
    });
    expect(replay.snapshot()).toMatchObject({
      state: 'completed',
      failureDetail: null,
      claimCount: 1,
    });
  });

  it('stops before later Analytics writes after observing claim cancellation', async () => {
    const replay = replayReportDatabase([
      replayPoint('192.0.2.1', 60),
      replayPoint('192.0.2.2', 40),
    ]);
    let attempts = 0;
    const processor = duplicateReplayProcessor(replay.database, {
      writeDataPoint(): void {
        attempts += 1;
        replay.cancel();
      },
    });

    await expect(processor.process(message(), 1)).rejects.toThrow(
      'claim was lost or cancelled',
    );
    expect(attempts).toBe(1);
    expect(replay.snapshot()).toMatchObject({
      state: 'failed',
      claimToken: null,
    });
  });

  it('rearms an unexpected replay failure before the first Analytics write', async () => {
    const replay = replayReportDatabase([replayPoint('192.0.2.1', 100)], {
      activeReadFailureAt: 1,
    });
    const writeDataPoint = vi.fn();
    const processor = duplicateReplayProcessor(replay.database, {
      writeDataPoint,
    });

    await expect(processor.process(message(), 1)).rejects.toThrow(
      'synthetic active-claim read failure',
    );
    expect(replay.snapshot()).toMatchObject({
      state: 'pending',
      claimToken: null,
      claimCount: 1,
    });

    await processor.process(message(), 2);

    expect(writeDataPoint).toHaveBeenCalledOnce();
    expect(replay.snapshot()).toMatchObject({
      state: 'completed',
      claimToken: null,
      claimCount: 2,
    });
  });

  it('terminally fails after a partial append when a later D1 read fails', async () => {
    const replay = replayReportDatabase(
      [replayPoint('192.0.2.1', 60), replayPoint('192.0.2.2', 40)],
      { activeReadFailureAt: 2 },
    );
    const writeDataPoint = vi.fn();
    const processor = duplicateReplayProcessor(replay.database, {
      writeDataPoint,
    });

    await expect(processor.process(message(), 1)).rejects.toThrow(
      'synthetic active-claim read failure',
    );
    await processor.process(message(), 2);

    expect(writeDataPoint).toHaveBeenCalledOnce();
    expect(replay.snapshot()).toMatchObject({
      state: 'failed',
      claimToken: null,
      claimCount: 1,
    });
    expect(replay.snapshot().failureDetail).toContain(
      'stopped to prevent duplicate points',
    );
  });

  it('terminally fails after all appends when the completion write fails', async () => {
    const replay = replayReportDatabase([replayPoint('192.0.2.1', 100)], {
      finishFailures: 1,
    });
    const writeDataPoint = vi.fn();
    const processor = duplicateReplayProcessor(replay.database, {
      writeDataPoint,
    });

    await expect(processor.process(message(), 1)).rejects.toThrow(
      'synthetic finish failure',
    );
    await processor.process(message(), 2);

    expect(writeDataPoint).toHaveBeenCalledOnce();
    expect(replay.snapshot()).toMatchObject({
      state: 'failed',
      claimToken: null,
      claimCount: 1,
    });
  });

  it('terminally fails a partial replay without rewriting successful points', async () => {
    const replay = replayReportDatabase([
      replayPoint('192.0.2.1', 60),
      replayPoint('192.0.2.2', 40),
    ]);
    let attempts = 0;
    const processor = duplicateReplayProcessor(replay.database, {
      writeDataPoint(): void {
        attempts += 1;
        if (attempts === 2) throw new Error('synthetic analytics failure');
      },
    });

    await processor.process(message(), 1);
    await processor.process(message(), 2);

    expect(attempts).toBe(2);
    expect(replay.snapshot()).toMatchObject({
      state: 'failed',
      claimCount: 1,
    });
    expect(replay.snapshot().failureDetail).toContain('1 failed');
  });

  it('terminally fails an overflow replay without rewriting the admitted point', async () => {
    const replay = replayReportDatabase([
      replayPoint('192.0.2.1', 60),
      replayPoint('192.0.2.2', 40),
    ]);
    const writeDataPoint = vi.fn();
    const processor = duplicateReplayProcessor(
      replay.database,
      { writeDataPoint },
      1,
    );

    await processor.process(message(), 1);
    await processor.process(message(), 2);

    expect(writeDataPoint).toHaveBeenCalledOnce();
    expect(replay.snapshot()).toMatchObject({
      state: 'failed',
      claimCount: 1,
    });
    expect(replay.snapshot().failureDetail).toContain(
      '1 exceeded the per-message limit',
    );
  });

  it('retries an unavailable trusted activity source before exhaustion', async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(
      () => Promise.resolve(),
    );
    const lookup = vi.fn(() =>
      Promise.resolve({ status: 'unavailable' as const }),
    );
    const activity = { lookup };
    const processor = processorWith(activity, batch);

    await expect(processor.process(message(), 1)).rejects.toThrow(
      'trusted Email Routing activity is unavailable',
    );
    expect(lookup).toHaveBeenCalledOnce();
    expect(batch).not.toHaveBeenCalled();
  });

  it('stores unknown provenance after the activity retry budget is exhausted', async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(
      () => Promise.resolve(),
    );
    const processor = processorWith(unavailableActivity(), batch);

    await processor.process(message(), 5);

    const commands = batch.mock.calls[0]?.[0] ?? [];
    const reportInsert = commands.find((command) =>
      command.sql.includes('INSERT INTO report'),
    );
    expect(reportInsert?.params.slice(-7)).toEqual([
      null,
      null,
      null,
      50,
      1,
      0,
      'include',
    ]);
  });

  it('does not invent a mechanism pass from platform admission with an unknown result', async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(
      () => Promise.resolve(),
    );
    const activity: EmailRoutingActivitySource = {
      lookup: vi.fn(() =>
        Promise.resolve({
          status: 'available' as const,
          records: [
            {
              eventId: 'activity-1',
              envelopeFrom: 'bounce@receiver.example.invalid',
              envelopeTo: 'token@reports.example.invalid',
              messageId: '<report@receiver.example.invalid>',
              observedAt: '2026-08-20T00:00:30.000Z',
              senderAuthentication: 'unknown' as const,
              spfAligned: null,
              dkimAligned: null,
            },
          ],
        }),
      ),
    };
    const processor = processorWith(activity, batch);

    await processor.process(message(), 1);

    const serialized = JSON.stringify(batch.mock.calls);
    expect(serialized).toContain('activity-1');
    expect(serialized).not.toContain('sender-authentication-passed');
  });

  it('never persists raw activity responses or platform account identifiers', async () => {
    const marker = 'private-platform-response-marker';
    const batch = vi.fn(() => Promise.resolve());
    const activity = {
      lookup: vi.fn(() =>
        Promise.resolve({
          status: 'available' as const,
          accountId: marker,
          rawResponse: marker,
          records: [
            {
              eventId: 'activity-safe-id',
              envelopeFrom: 'bounce@receiver.example.invalid',
              envelopeTo: 'token@reports.example.invalid',
              messageId: '<report@receiver.example.invalid>',
              observedAt: '2026-08-20T00:00:30.000Z',
              senderAuthentication: 'pass' as const,
              spfAligned: true,
              dkimAligned: null,
            },
          ],
        }),
      ),
    };
    const processor = processorWith(activity, batch);

    await processor.process(message(), 1);

    expect(JSON.stringify(batch.mock.calls)).not.toContain(marker);
  });
});

function processorWith(
  activity: EmailRoutingActivitySource,
  batch: (commands: readonly SqlCommand[]) => Promise<void>,
) {
  return createArchivedReportProcessor({
    archive: archiveWith(aggregateXml()),
    reports: reportDatabase(batch),
    triage: triageDatabase(),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    emailRoutingActivity: activity,
    maxProvenanceAttempts: 5,
    now: () => new Date('2026-08-20T00:01:00.000Z'),
  });
}

function processorWithoutActivity(
  batch: (commands: readonly SqlCommand[]) => Promise<void>,
) {
  return createArchivedReportProcessor({
    archive: archiveWith(aggregateXml()),
    reports: reportDatabase(batch),
    triage: triageDatabase(),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    now: () => new Date('2026-08-20T00:01:00.000Z'),
  });
}

function unavailableActivity(): EmailRoutingActivitySource {
  return {
    lookup: vi.fn(() => Promise.resolve({ status: 'unavailable' as const })),
  };
}

function reportDatabase(
  batch: (commands: readonly SqlCommand[]) => Promise<void>,
): ReportDatabase {
  return {
    first<T>(command: SqlCommand): Promise<T | null> {
      return Promise.resolve(
        (command.sql.includes('FROM monitored_domain')
          ? { is_active: 1 }
          : null) as T | null,
      );
    },
    all: () => Promise.resolve([]),
    batch,
  };
}

function duplicateReplayProcessor(
  reports: ReportDatabase,
  analytics: { writeDataPoint(point: unknown): void },
  budget = 250,
) {
  return createArchivedReportProcessor({
    archive: archiveWith(aggregateXml()),
    reports,
    triage: triageDatabase(),
    analytics,
    rollupBudgetFactory: () => ({ remaining: budget }),
    maxDecompressedBytes: 1024 * 1024,
    now: () => new Date('2026-08-20T00:01:00.000Z'),
  });
}

function replayPoint(sourceIp: string, messageCount: number) {
  return {
    tenant_id: 'default',
    report_id: 41,
    report_type: 'dmarc-aggregate',
    policy_domain: 'example.invalid',
    reporter_org: 'Synthetic Reporter',
    source_ip: sourceIp,
    disposition: 'reject',
    dkim_evaluated: 'pass',
    spf_evaluated: 'fail',
    provider_key: '',
    message_count: messageCount,
  };
}

function replayReportDatabase(
  points: readonly ReturnType<typeof replayPoint>[],
  failurePlan: {
    readonly activeReadFailureAt?: number;
    readonly finishFailures?: number;
  } = {},
) {
  let state: 'pending' | 'in-flight' | 'completed' | 'failed' = 'pending';
  let failureDetail: string | null = null;
  let claimToken: string | null = null;
  let claimCount = 0;
  let activeReadCount = 0;
  let remainingFinishFailures = failurePlan.finishFailures ?? 0;
  const database: ReportDatabase = {
    first<T>(command: SqlCommand): Promise<T | null> {
      return Promise.resolve(
        (command.sql.includes('FROM monitored_domain')
          ? { is_active: 1 }
          : { id: 41 }) as T,
      );
    },
    async all<T>(command: SqlCommand): Promise<readonly T[]> {
      await Promise.resolve();
      if (command.sql.includes("SET state = 'in-flight'")) {
        if (state !== 'pending') return [];
        state = 'in-flight';
        claimToken = String(command.params[0]);
        claimCount += 1;
        return [
          {
            tenant_id: 'default',
            report_id: 41,
            claim_token: claimToken,
          },
        ] as unknown as readonly T[];
      }
      if (command.sql.includes('SET state = ?')) {
        if (remainingFinishFailures > 0) {
          remainingFinishFailures -= 1;
          throw new Error('synthetic finish failure');
        }
        if (
          state !== 'in-flight' ||
          claimToken === null ||
          command.params[5] !== claimToken
        ) {
          return [];
        }
        const next = command.params[0];
        if (next !== 'completed' && next !== 'failed') return [];
        state = next;
        failureDetail =
          typeof command.params[1] === 'string' ? command.params[1] : null;
        claimToken = null;
        return [
          { tenant_id: 'default', report_id: 41 },
        ] as unknown as readonly T[];
      }
      if (command.sql.includes("SET state = 'pending'")) {
        if (
          state !== 'in-flight' ||
          claimToken === null ||
          command.params[3] !== claimToken
        ) {
          return [];
        }
        state = 'pending';
        failureDetail = null;
        claimToken = null;
        return [
          { tenant_id: 'default', report_id: 41 },
        ] as unknown as readonly T[];
      }
      if (command.sql.includes('SELECT replay.tenant_id')) {
        activeReadCount += 1;
        if (activeReadCount === failurePlan.activeReadFailureAt) {
          throw new Error('synthetic active-claim read failure');
        }
        return state === 'in-flight' && command.params[2] === claimToken
          ? ([
              { tenant_id: 'default', report_id: 41 },
            ] as unknown as readonly T[])
          : [];
      }
      if (command.sql.includes('detail.source_ip')) {
        return state === 'in-flight' && command.params[2] === claimToken
          ? (points as readonly T[])
          : [];
      }
      return [];
    },
    batch: () => Promise.resolve(),
  };
  return {
    database,
    cancel() {
      state = 'failed';
      failureDetail = 'Replay cancelled by an effective exclusion.';
      claimToken = null;
    },
    snapshot: () => ({ state, failureDetail, claimToken, claimCount }),
  };
}

function triageDatabase(): TriageDatabase {
  return {
    run: () => Promise.resolve({ changes: 1 }),
    all: () => Promise.resolve([]),
    first: () => Promise.resolve(null),
  };
}

function archiveWith(source: string) {
  return {
    get(): Promise<{ body: ReadableStream<Uint8Array> }> {
      const bytes = new TextEncoder().encode(source);
      return Promise.resolve({
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      });
    },
  };
}

function message() {
  return {
    tenantId: 'default',
    r2Key: 'raw/dmarc-aggregate/2026-08-20/authenticity.xml',
    reportTypeHint: 'dmarc-aggregate' as const,
    envelopeFrom: 'bounce@receiver.example.invalid',
    envelopeTo: 'token@reports.example.invalid',
    messageId: '<report@receiver.example.invalid>',
    receivedAt: '2026-08-20T00:00:00.000Z',
    rawSize: 512,
    sha256: 'a'.repeat(64),
  };
}

function aggregateXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata>
    <org_name>Synthetic Reporter</org_name>
    <email>reports@receiver.example.invalid</email>
    <report_id>authenticity-report</report_id>
    <date_range><begin>1776556800</begin><end>1776643200</end></date_range>
  </report_metadata>
  <policy_published><domain>example.invalid</domain><p>reject</p></policy_published>
  <record>
    <row>
      <source_ip>192.0.2.1</source_ip><count>100</count>
      <policy_evaluated><disposition>reject</disposition><dkim>pass</dkim><spf>fail</spf></policy_evaluated>
    </row>
    <identifiers><header_from>example.invalid</header_from></identifiers>
    <auth_results/>
  </record>
</feedback>`;
}
