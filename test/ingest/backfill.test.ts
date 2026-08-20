import { describe, expect, it } from 'vitest';

import {
  adaptDirectory,
  adaptMaildir,
  adaptMbox,
  runBackfill,
} from '../../src/ingest/backfill';
import { createArchivedReportProcessor } from '../../src/storage/report-processor';
import type {
  ReportDatabase,
  SqlCommand,
} from '../../src/storage/report-writer';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

describe('historical report backfill', () => {
  it('adapts each mbox message without treating an escaped body line as a separator', () => {
    const items = adaptMbox(
      encoder.encode(
        [
          'From first@example.invalid Tue Aug 18 01:00:00 2026',
          'Message-ID: <first@example.invalid>',
          '',
          'first body',
          '>From remains body data',
          '>>From remains escaped once',
          'From second@example.invalid Tue Aug 18 02:00:00 2026',
          'Message-ID: <second@example.invalid>',
          '',
          'second body',
          '',
        ].join('\n'),
      ),
    );

    expect(items).toHaveLength(2);
    expect(items.map((item) => item.envelopeFrom)).toEqual([
      'first@example.invalid',
      'second@example.invalid',
    ]);
    expect(decoder.decode(items[0]?.bytes)).toContain('From remains body data');
    expect(decoder.decode(items[0]?.bytes)).not.toContain(
      '>From remains body data',
    );
    expect(decoder.decode(items[0]?.bytes)).toContain(
      '>From remains escaped once',
    );
    expect(decoder.decode(items[0]?.bytes)).not.toContain(
      '>>From remains escaped once',
    );
    expect(decoder.decode(items[1]?.bytes)).toContain(
      'Message-ID: <second@example.invalid>',
    );
  });

  it('adapts maildir new and cur messages while ignoring temporary files', () => {
    const items = adaptMaildir([
      { path: 'maildir/new/one', bytes: encoder.encode('one') },
      { path: 'maildir/cur/two:2,S', bytes: encoder.encode('two') },
      { path: 'maildir/tmp/incomplete', bytes: encoder.encode('partial') },
    ]);

    expect(items.map((item) => item.name)).toEqual([
      'maildir/new/one',
      'maildir/cur/two:2,S',
    ]);
    expect(items.map((item) => item.extension)).toEqual(['eml', 'eml']);
  });

  it('wraps raw directory attachments as messages and marks unsupported extensions for failure', () => {
    const items = adaptDirectory([
      { path: 'archive/report.XML', bytes: encoder.encode('<feedback/>') },
      { path: 'archive/report.json', bytes: encoder.encode('{}') },
      { path: 'archive/notes.txt', bytes: encoder.encode('not a report') },
    ]);

    expect(items.map((item) => [item.name, item.extension])).toEqual([
      ['archive/report.XML', 'eml'],
      ['archive/report.json', 'eml'],
      ['archive/notes.txt', null],
    ]);
    expect(decoder.decode(items[0]?.bytes)).toContain(
      'Content-Disposition: attachment; filename="report.XML"',
    );
  });

  it('reports an item failure and continues through the live processor boundary', async () => {
    const archive = memoryArchive();
    const processed: string[] = [];
    const progress: unknown[] = [];
    let calls = 0;
    const summary = await runBackfill(
      adaptDirectory([
        { path: 'archive/notes.txt', bytes: encoder.encode('not a report') },
        { path: 'archive/first.xml', bytes: encoder.encode('<first/>') },
        { path: 'archive/second.xml', bytes: encoder.encode('<second/>') },
      ]),
      {
        archive: archive.bucket,
        processor: {
          process(message, attempts): Promise<void> {
            expect(attempts).toBe(1);
            expect(message.ingestOrigin).toBe('operator-upload');
            calls += 1;
            if (calls === 1) return Promise.reject(new Error('bad report'));
            processed.push(message.r2Key);
            return Promise.resolve();
          },
        },
        tenantId: 'default',
        defaultEnvelopeFrom: 'backfill@example.invalid',
        defaultEnvelopeTo: 'reports@example.invalid',
        now: () => new Date('2026-08-18T04:00:00.000Z'),
        keyGenerator: ({ extension }) =>
          `raw/unknown/2026-08-18/${String(calls + 1)}.${extension}`,
        fixedLengthStreamFactory: () =>
          new TransformStream<Uint8Array, Uint8Array>(),
        onProgress(item): void {
          progress.push(item);
        },
      },
    );

    expect(summary).toEqual({
      total: 3,
      processed: 1,
      failed: 2,
      failures: [
        {
          name: 'archive/notes.txt',
          error: 'unsupported backfill file extension',
        },
        { name: 'archive/first.xml', error: 'bad report' },
      ],
    });
    expect(processed).toHaveLength(1);
    expect(progress).toEqual([
      expect.objectContaining({ completed: 1, status: 'failed' }),
      expect.objectContaining({ completed: 2, status: 'failed' }),
      expect.objectContaining({ completed: 3, status: 'processed' }),
    ]);
    expect(
      [...archive.objects.keys()].filter((key) => key.startsWith('raw/')),
    ).toHaveLength(2);
  });

  it('replays the same file through production dedupe without a second storage batch', async () => {
    const archive = memoryArchive();
    let stored = false;
    let batches = 0;
    const reports: ReportDatabase = {
      all: () => Promise.resolve([]),
      first<T>(command: SqlCommand): Promise<T | null> {
        const result = command.sql.includes('FROM monitored_domain')
          ? { is_active: 1 }
          : command.sql.includes('FROM report') && stored
            ? { id: 42 }
            : null;
        return Promise.resolve(result as T | null);
      },
      batch(): Promise<void> {
        batches += 1;
        stored = true;
        return Promise.resolve();
      },
    };
    const processor = createArchivedReportProcessor({
      archive: archive.bucket,
      reports,
      triage: {
        run: () => Promise.resolve({ changes: 1 }),
        all: () => Promise.resolve([]),
        first: () => Promise.resolve(null),
      },
      analytics: { writeDataPoint: () => undefined },
      rollupBudgetFactory: () => ({ remaining: 250 }),
      maxDecompressedBytes: 1024 * 1024,
    });
    const items = adaptDirectory([
      {
        path: 'archive/report.xml',
        bytes: encoder.encode(aggregateReport()),
      },
    ]);
    let key = 0;
    const options = {
      archive: archive.bucket,
      processor,
      tenantId: 'default',
      defaultEnvelopeFrom: 'backfill@example.invalid',
      defaultEnvelopeTo: 'reports@example.invalid',
      now: () => new Date('2026-08-18T04:00:00.000Z'),
      keyGenerator: () => `raw/unknown/2026-08-18/${String((key += 1))}.eml`,
      fixedLengthStreamFactory: () =>
        new TransformStream<Uint8Array, Uint8Array>(),
    };

    const first = await runBackfill(items, options);
    const replay = await runBackfill(items, options);

    expect(first.failures).toEqual([]);
    expect(replay.failures).toEqual([]);
    expect(batches).toBe(1);
  });

  it('rejects a non-ISO received timestamp as an item failure before archiving', async () => {
    const archive = memoryArchive();
    const summary = await runBackfill(
      [
        {
          name: 'invalid-date.eml',
          bytes: encoder.encode('message'),
          extension: 'eml',
          receivedAt: 'not-a-timestamp',
        },
      ],
      {
        archive: archive.bucket,
        processor: { process: () => Promise.resolve() },
        tenantId: 'default',
        defaultEnvelopeFrom: 'backfill@example.invalid',
        defaultEnvelopeTo: 'reports@example.invalid',
      },
    );

    expect(summary).toMatchObject({
      total: 1,
      processed: 0,
      failed: 1,
      failures: [
        {
          name: 'invalid-date.eml',
          error: 'backfill receivedAt must be a valid ISO timestamp',
        },
      ],
    });
    expect(archive.objects).toHaveLength(0);
  });
});

function memoryArchive() {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    bucket: {
      async put(key: string, value: ReadableStream<Uint8Array>) {
        objects.set(key, await readStream(value));
        return {};
      },
      get(key: string): Promise<{ body: ReadableStream<Uint8Array> } | null> {
        const value = objects.get(key);
        return Promise.resolve(
          value === undefined ? null : { body: streamFrom(value) },
        );
      },
      delete(key: string): Promise<void> {
        objects.delete(key);
        return Promise.resolve();
      },
    },
  };
}

function streamFrom(value: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(value);
      controller.close();
    },
  });
}

async function readStream(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    length += chunk.byteLength;
  }
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function aggregateReport(): string {
  return `<feedback>
    <report_metadata>
      <org_name>Synthetic Reporter</org_name>
      <email>reports@reporter.example.invalid</email>
      <report_id>historical-report-1</report_id>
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
