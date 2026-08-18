import { expect, it } from 'vitest';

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
  const email = options.includeReporterEmail
    ? '<email>reports@reporter.example.invalid</email>'
    : '';
  const xml = `<feedback>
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
