import { expect, it, vi } from 'vitest';

import { PermanentQueueFailure } from '../../src/storage/queue-consumer';
import {
  createArchivedReportProcessor,
  rollupTriageIssues,
} from '../../src/storage/report-processor';
import type {
  ReportDatabase,
  SqlCommand,
} from '../../src/storage/report-writer';
import type {
  TriageDatabase,
  TriageSqlCommand,
} from '../../src/storage/triage';

it('triages a parsed report missing required storage fields as permanent', async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateMessage({ includeReporterEmail: false })),
    reports: unusedReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: {
      writeDataPoint(point): void {
        void point;
      },
    },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    now: () => new Date('2026-08-18T03:00:00.000Z'),
  });

  let failure: unknown;
  try {
    await processor.process(messageBody('missing-email'), 1);
  } catch (error: unknown) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(PermanentQueueFailure);
  expect(failure).toMatchObject({ code: 'invalid-payload' });
  expect(triageCommands).toHaveLength(1);
  expect(triageCommands[0]?.params).toEqual(
    expect.arrayContaining(['malformed', 'invalid-payload']),
  );
});

it('stores a directly archived aggregate XML report', async () => {
  const reports = storingReportDatabase();
  const batch = vi.spyOn(reports, 'batch');
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateXml({ includeReporterEmail: true })),
    reports,
    triage: capturingTriageDatabase(triageCommands),
    analytics: {
      writeDataPoint(point): void {
        void point;
      },
    },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process(
    {
      ...messageBody('direct-aggregate'),
      r2Key: 'raw/dmarc-aggregate/2026-08-18/direct-aggregate.xml',
    },
    1,
  );

  expect(batch).toHaveBeenCalledOnce();
  expect(triageCommands).toHaveLength(1);
  expect(triageCommands[0]?.sql).toContain("reprocess_status = 'resolved'");
  expect(triageCommands[0]?.params).toEqual([
    'default',
    'raw/dmarc-aggregate/2026-08-18/direct-aggregate.xml',
    0,
    expect.any(String),
  ]);
});

it('retries when the exceptional triage-resolution write fails after storage', async () => {
  const reports = storingReportDatabase();
  const batch = vi.spyOn(reports, 'batch');
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateXml({ includeReporterEmail: true })),
    reports,
    triage: {
      run: () => Promise.reject(new Error('triage resolve unavailable')),
      all: () => Promise.resolve([]),
      first: () => Promise.resolve(null),
    },
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await expect(
    processor.process(
      {
        ...messageBody('direct-resolve-failure'),
        r2Key: 'raw/dmarc-aggregate/2026-08-18/direct-resolve-failure.xml',
      },
      1,
    ),
  ).rejects.toThrow('triage resolve unavailable');
  expect(batch).toHaveBeenCalledOnce();
});

it('triages an entity-bearing directly archived payload as permanent', async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(
      '<!DOCTYPE feedback [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><feedback>&xxe;</feedback>',
    ),
    reports: unusedReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: {
      writeDataPoint(point): void {
        void point;
      },
    },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    now: () => new Date('2026-08-18T03:00:00.000Z'),
  });

  let failure: unknown;
  try {
    await processor.process(
      {
        ...messageBody('direct-entity'),
        r2Key: 'raw/unknown/2026-08-18/direct-entity.xml',
        reportTypeHint: 'unknown',
      },
      1,
    );
  } catch (error: unknown) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(PermanentQueueFailure);
  expect(failure).toMatchObject({ code: 'doctype-or-entity' });
  expect(triageCommands).toHaveLength(1);
  expect(triageCommands[0]?.params).toEqual(
    expect.arrayContaining(['malformed', 'doctype-or-entity']),
  );
});

it('enforces the configured raw ceiling on a directly archived payload', async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(
      '<feedback><report_metadata/><policy_published/></feedback>',
    ),
    reports: unusedReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxRawBytes: 8,
    maxDecompressedBytes: 1024 * 1024,
  });

  await expect(
    processor.process(
      {
        ...messageBody('direct-too-large'),
        r2Key: 'raw/unknown/2026-08-18/direct-too-large.xml',
      },
      1,
    ),
  ).rejects.toMatchObject({ code: 'compressed-size-exceeded' });
  expect(triageCommands).toHaveLength(1);
});

it('gives each queue message a fresh rollup budget', async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const points: unknown[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateMessage({ includeReporterEmail: true })),
    reports: storingReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: {
      writeDataPoint(point): void {
        points.push(point);
      },
    },
    rollupBudgetFactory: () => ({ remaining: 1 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process(messageBody('first'), 1);
  await processor.process(messageBody('second'), 1);

  expect(points).toHaveLength(2);
  expect(
    triageCommands.some((command) =>
      command.params.includes('rollup-cap-exceeded'),
    ),
  ).toBe(false);
});

it('stores one report row when the same parsed queue pointer is replayed', async () => {
  const reportRows: StoredReportRow[] = [];
  const analyticsPoints: unknown[] = [];
  const enrichedSources: unknown[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateMessage({ includeReporterEmail: true })),
    reports: replayAwareReportDatabase(reportRows),
    triage: capturingTriageDatabase([]),
    analytics: {
      writeDataPoint(point): void {
        analyticsPoints.push(point);
      },
    },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    enrichSource(source): Promise<void> {
      enrichedSources.push(source);
      return Promise.resolve();
    },
  });
  const pointer = messageBody('replayed');

  await processor.process(pointer, 1);
  await processor.process(pointer, 2);

  expect(reportRows).toHaveLength(1);
  expect(reportRows[0]).toMatchObject({
    tenantId: 'default',
    reporterEmail: 'reports@reporter.example.invalid',
    externalReportId: 'synthetic-report',
  });
  expect(analyticsPoints).toHaveLength(1);
  expect(enrichedSources).toEqual([
    {
      tenantId: 'default',
      ip: '192.0.2.1',
      observedAt: '2026-08-18T01:00:00.000Z',
    },
    {
      tenantId: 'default',
      ip: '192.0.2.1',
      observedAt: '2026-08-18T01:00:00.000Z',
    },
  ]);
});

it('turns failed and overflowed rollups into explicit triage issues', () => {
  expect(rollupTriageIssues({ failed: 2, overflow: 3 })).toEqual([
    {
      kind: 'rollup-failed',
      errorCode: 'rollup-write-failed',
      errorDetail: '2 rollup points failed to write',
    },
    {
      kind: 'rollup-overflow',
      errorCode: 'rollup-cap-exceeded',
      errorDetail: '3 rollup points require reprocessing',
    },
  ]);
});

it('keeps a stored report usable when optional source enrichment fails', async () => {
  const reports = storingReportDatabase();
  const batch = vi.spyOn(reports, 'batch');
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateMessage({ includeReporterEmail: true })),
    reports,
    triage: capturingTriageDatabase([]),
    analytics: {
      writeDataPoint(point): void {
        void point;
      },
    },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    enrichSource: () => Promise.reject(new Error('source store unavailable')),
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  });

  await processor.process(messageBody('enrichment-failed'), 1);
  expect(batch).toHaveBeenCalledOnce();
});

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

function unusedReportDatabase(): ReportDatabase {
  return {
    first: () => Promise.reject(new Error('database should not be queried')),
    batch: () => Promise.reject(new Error('database should not be queried')),
  };
}

function storingReportDatabase(): ReportDatabase {
  return {
    first<T>(command: SqlCommand): Promise<T | null> {
      const result = command.sql.includes('FROM monitored_domain')
        ? { is_active: 1 }
        : null;
      return Promise.resolve(result as T | null);
    },
    batch: () => Promise.resolve(),
  };
}

interface StoredReportRow {
  readonly id: number;
  readonly tenantId: string;
  readonly reporterEmail: string;
  readonly externalReportId: string;
  readonly periodStart: number;
  readonly periodEnd: number;
}

function replayAwareReportDatabase(rows: StoredReportRow[]): ReportDatabase {
  return {
    first<T>(command: SqlCommand): Promise<T | null> {
      let result: Record<string, unknown> | null = null;
      if (command.sql.includes('FROM monitored_domain')) {
        result = { is_active: 1 };
      } else if (command.sql.includes('FROM report')) {
        const [
          tenantId,
          reporterEmail,
          externalReportId,
          periodStart,
          periodEnd,
        ] = command.params;
        const row = rows.find(
          (candidate) =>
            candidate.tenantId === tenantId &&
            candidate.reporterEmail === reporterEmail &&
            candidate.externalReportId === externalReportId &&
            candidate.periodStart === periodStart &&
            candidate.periodEnd === periodEnd,
        );
        result = row === undefined ? null : { id: row.id };
      }
      return Promise.resolve((result ?? null) as T | null);
    },
    batch(commands: readonly SqlCommand[]): Promise<void> {
      const insert = commands.find((command) =>
        command.sql.includes('INSERT INTO report'),
      );
      if (insert === undefined) throw new Error('report insert is required');
      rows.push({
        id: requiredNumber(insert.params[0]),
        tenantId: requiredString(insert.params[1]),
        reporterEmail: requiredString(insert.params[3]),
        externalReportId: requiredString(insert.params[4]),
        periodStart: requiredNumber(insert.params[7]),
        periodEnd: requiredNumber(insert.params[8]),
      });
      return Promise.resolve();
    },
  };
}

function requiredString(value: unknown): string {
  if (typeof value !== 'string') throw new Error('string value is required');
  return value;
}

function requiredNumber(value: unknown): number {
  if (typeof value !== 'number') throw new Error('number value is required');
  return value;
}

function capturingTriageDatabase(commands: TriageSqlCommand[]): TriageDatabase {
  return {
    run(command): Promise<{ changes: number }> {
      commands.push(command);
      return Promise.resolve({ changes: 1 });
    },
    all: () => Promise.resolve([]),
    first: () => Promise.resolve(null),
  };
}

function messageBody(suffix: string) {
  return {
    tenantId: 'default',
    r2Key: `raw/dmarc-aggregate/2026-08-18/${suffix}.eml`,
    reportTypeHint: 'dmarc-aggregate' as const,
    envelopeFrom: 'sender@example.invalid',
    envelopeTo: 'recipient@example.invalid',
    messageId: null,
    receivedAt: '2026-08-18T01:00:00.000Z',
    rawSize: 3,
    sha256: 'a'.repeat(64),
  };
}

function aggregateMessage(options: { includeReporterEmail: boolean }): string {
  const xml = aggregateXml(options);
  return [
    'From: sender@example.invalid',
    'To: recipient@example.invalid',
    'Content-Type: multipart/mixed; boundary="b"',
    '',
    '--b',
    'Content-Type: application/xml',
    'Content-Disposition: attachment; filename="report.xml"',
    '',
    xml,
    '--b--',
    '',
  ].join('\r\n');
}

function aggregateXml(options: { includeReporterEmail: boolean }): string {
  const email = options.includeReporterEmail
    ? '<email>reports@reporter.example.invalid</email>'
    : '';
  return `<feedback>
    <report_metadata>
      <org_name>Synthetic Reporter</org_name>
      ${email}
      <report_id>synthetic-report</report_id>
      <date_range><begin>1786924800</begin><end>1787011200</end></date_range>
    </report_metadata>
    <policy_published><domain>example.invalid</domain><p>none</p></policy_published>
    <record>
      <row><source_ip>192.0.2.1</source_ip><count>1</count>
        <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated>
      </row>
      <identifiers><header_from>example.invalid</header_from></identifiers>
      <auth_results/>
    </record>
  </feedback>`;
}
