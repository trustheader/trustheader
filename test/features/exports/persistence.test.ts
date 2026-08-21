import { describe, expect, it, vi } from 'vitest';

import {
  createD1ScheduledExportRepository,
  type ExportPersistenceDatabase,
} from '../../../src/features/exports/persistence';
import type { ExportArtifactDescriptor } from '../../../src/features/exports/types';

describe('scheduled export artifact persistence', () => {
  it('rejects a completion when no running period was transitioned', async () => {
    const repository = createD1ScheduledExportRepository(
      database(),
      archiveBucket(),
    );

    await expect(
      repository.completePeriod(
        'tenant-a',
        'schedule-1',
        descriptor().periodKey,
        [],
        descriptor().createdAt,
      ),
    ).rejects.toThrow('export completion did not transition a running period');
  });

  it('rejects a failure when no running period was transitioned', async () => {
    const repository = createD1ScheduledExportRepository(
      database(),
      archiveBucket(),
    );

    await expect(
      repository.failPeriod(
        'tenant-a',
        'schedule-1',
        descriptor().periodKey,
        descriptor().createdAt,
        'generation failed',
      ),
    ).rejects.toThrow('export failure did not transition a running period');
  });

  it('rejects delivery bookkeeping when no completed period was updated', async () => {
    const repository = createD1ScheduledExportRepository(
      database(),
      archiveBucket(),
    );
    if (repository.recordDeliveryFailure === undefined) {
      throw new Error('delivery failure recorder is not mounted');
    }

    await expect(
      repository.recordDeliveryFailure(
        'tenant-a',
        'schedule-1',
        descriptor().periodKey,
        descriptor().createdAt,
        'delivery failed',
      ),
    ).rejects.toThrow(
      'export delivery failure did not update a completed period',
    );
  });

  it('rejects an invalid schedule identifier before uploading bytes', async () => {
    const archive = archiveBucket();
    const repository = createD1ScheduledExportRepository(database(), archive);

    await expect(
      repository.put(
        'tenant-a',
        { ...descriptor(), scheduleId: '   ' },
        textStream('{}'),
      ),
    ).rejects.toThrow('export schedule ID is invalid');
    expect(archive.put.mock.calls).toHaveLength(0);
  });

  it('enforces the application identifier contract before uploading bytes', async () => {
    const archive = archiveBucket();
    const repository = createD1ScheduledExportRepository(database(), archive);

    await expect(
      repository.put(
        'tenant-a',
        { ...descriptor(), scheduleId: 'schedule with spaces' },
        textStream('{}'),
      ),
    ).rejects.toThrow('export schedule ID is invalid');
    expect(archive.put.mock.calls).toHaveLength(0);
  });

  it('rejects an invalid artifact timestamp before uploading bytes', async () => {
    const archive = archiveBucket();
    const repository = createD1ScheduledExportRepository(database(), archive);

    await expect(
      repository.put(
        'tenant-a',
        { ...descriptor(), createdAt: 'not-an-instant' },
        textStream('{}'),
      ),
    ).rejects.toThrow('export artifact createdAt is invalid');
    expect(archive.put.mock.calls).toHaveLength(0);
  });

  it('removes an uploaded object when its metadata write fails', async () => {
    const archive = archiveBucket();
    const failedDatabase = database();
    failedDatabase.first = () =>
      Promise.reject(new Error('metadata write unavailable'));
    const repository = createD1ScheduledExportRepository(
      failedDatabase,
      archive,
    );

    await expect(
      repository.put('tenant-a', descriptor(), textStream('{}')),
    ).rejects.toThrow('metadata write unavailable');
    expect(archive.delete.mock.calls).toHaveLength(1);
    expect(archive.delete.mock.calls[0]?.[0]).toMatch(
      /^exports\/tenant-a\/schedule-1\//u,
    );
  });

  it('uses bounded keyset queries for every API-facing collection', async () => {
    const queries: { sql: string; params: readonly unknown[] }[] = [];
    const boundedDatabase = database();
    boundedDatabase.all = (query) => {
      queries.push(query);
      return Promise.resolve([]);
    };
    const repository = createD1ScheduledExportRepository(
      boundedDatabase,
      archiveBucket(),
    );

    await repository.listSchedules('tenant-a', {
      limit: 51,
      after: 'schedule-1',
    });
    await repository.listRuns('tenant-a', 'schedule-1', {
      limit: 51,
      after: {
        periodEnd: '2026-08-02T00:00:00.000Z',
        periodKey: descriptor().periodKey,
      },
    });
    if (repository.list === undefined) {
      throw new Error('artifact list repository is not mounted');
    }
    await repository.list('tenant-a', 'schedule-1', undefined, {
      limit: 51,
      after: {
        createdAt: descriptor().createdAt,
        artifactId: 'artifact-1',
      },
    });

    expect(queries).toHaveLength(3);
    expect(queries[0]?.sql).toContain('schedule_id > ?2');
    expect(queries[0]?.sql).toContain('LIMIT ?3');
    expect(queries[0]?.params).toEqual(['tenant-a', 'schedule-1', 51]);
    expect(queries[1]?.sql).toContain('period_end < ?3');
    expect(queries[1]?.sql).toContain('LIMIT ?5');
    expect(queries[1]?.params.at(-1)).toBe(51);
    expect(queries[2]?.sql).toContain('created_at < ?3');
    expect(queries[2]?.sql).toContain('LIMIT ?5');
    expect(queries[2]?.params.at(-1)).toBe(51);
  });
});

function descriptor(): ExportArtifactDescriptor {
  return {
    tenantId: 'tenant-a',
    scheduleId: 'schedule-1',
    periodKey: '2026-08-01T00:00:00.000Z/2026-08-02T00:00:00.000Z',
    kind: 'json',
    filename: 'scheduled.json',
    contentType: 'application/json; charset=utf-8',
    createdAt: '2026-08-02T00:01:00.000Z',
  };
}

function textStream(value: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(value));
      controller.close();
    },
  });
}

function database(): ExportPersistenceDatabase {
  return {
    all: () => Promise.resolve([]),
    first: () => Promise.resolve(null),
    batch: () => Promise.resolve([]),
  };
}

function archiveBucket(): R2Bucket & {
  put: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
} {
  return {
    put: vi.fn(() => Promise.resolve({ size: 2 } as R2Object)),
    delete: vi.fn(() => Promise.resolve()),
    head: vi.fn(() => Promise.resolve(null)),
    get: vi.fn(() => Promise.resolve(null)),
    list: vi.fn(() =>
      Promise.resolve({
        objects: [],
        delimitedPrefixes: [],
        truncated: false,
      }),
    ),
    createMultipartUpload: vi.fn(() => Promise.reject(new Error('not used'))),
    resumeMultipartUpload: vi.fn(() => {
      throw new Error('not used');
    }),
  } as unknown as R2Bucket & {
    put: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
}
