import { describe, expect, it, vi } from "vitest";

import {
  createD1ScheduledExportRepository,
  type ExportPersistenceDatabase,
} from "../../../src/features/exports/persistence";
import type { ExportArtifactDescriptor } from "../../../src/features/exports/types";

const claimToken = "00000000-0000-4000-8000-000000000001";

describe("scheduled export artifact persistence", () => {
  it("rejects a completion when no running period was transitioned", async () => {
    const repository = createD1ScheduledExportRepository(database(), archiveBucket());

    await expect(
      repository.completePeriod(
        "tenant-a",
        "schedule-1",
        descriptor().periodKey,
        claimToken,
        [],
        descriptor().createdAt,
      ),
    ).rejects.toThrow("export completion did not transition a running period");
  });

  it("rejects a failure when no running period was transitioned", async () => {
    const repository = createD1ScheduledExportRepository(database(), archiveBucket());

    await expect(
      repository.failPeriod(
        "tenant-a",
        "schedule-1",
        descriptor().periodKey,
        claimToken,
        descriptor().createdAt,
        "generation failed",
      ),
    ).rejects.toThrow("export failure did not transition a running period");
  });

  it("rejects delivery bookkeeping when no completed period was updated", async () => {
    const repository = createD1ScheduledExportRepository(database(), archiveBucket());
    if (repository.recordDeliveryFailure === undefined) {
      throw new Error("delivery failure recorder is not mounted");
    }

    await expect(
      repository.recordDeliveryFailure(
        "tenant-a",
        "schedule-1",
        descriptor().periodKey,
        descriptor().createdAt,
        "delivery failed",
      ),
    ).rejects.toThrow("export delivery failure did not update a completed period");
  });

  it("rejects an invalid schedule identifier before uploading bytes", async () => {
    const archive = archiveBucket();
    const repository = createD1ScheduledExportRepository(database(), archive);

    await expect(
      repository.put(
        "tenant-a",
        { ...descriptor(), scheduleId: "   " },
        textStream("{}"),
        claimToken,
      ),
    ).rejects.toThrow("export schedule ID is invalid");
    expect(archive.put.mock.calls).toHaveLength(0);
  });

  it("enforces the application identifier contract before uploading bytes", async () => {
    const archive = archiveBucket();
    const repository = createD1ScheduledExportRepository(database(), archive);

    await expect(
      repository.put(
        "tenant-a",
        { ...descriptor(), scheduleId: "schedule with spaces" },
        textStream("{}"),
        claimToken,
      ),
    ).rejects.toThrow("export schedule ID is invalid");
    expect(archive.put.mock.calls).toHaveLength(0);
  });

  it("rejects an invalid artifact timestamp before uploading bytes", async () => {
    const archive = archiveBucket();
    const repository = createD1ScheduledExportRepository(database(), archive);

    await expect(
      repository.put(
        "tenant-a",
        { ...descriptor(), createdAt: "not-an-instant" },
        textStream("{}"),
        claimToken,
      ),
    ).rejects.toThrow("export artifact createdAt is invalid");
    expect(archive.put.mock.calls).toHaveLength(0);
  });

  it("never uploads an object when its pending row cannot commit", async () => {
    const archive = archiveBucket();
    const failedDatabase = database();
    failedDatabase.first = () => Promise.reject(new Error("metadata write unavailable"));
    const repository = createD1ScheduledExportRepository(failedDatabase, archive);

    await expect(
      repository.put("tenant-a", descriptor(), textStream("{}"), claimToken),
    ).rejects.toThrow("metadata write unavailable");
    expect(archive.put.mock.calls).toHaveLength(0);
    expect(archive.delete.mock.calls).toHaveLength(0);
  });

  it("commits a pending key before upload and hides it from listing and download", async () => {
    const calls: string[] = [];
    const store = storingDatabase();
    const originalFirst = store.first;
    store.first = async (query) => {
      calls.push(query.sql);
      return originalFirst(query);
    };
    const archive = archiveBucket();
    archive.put.mockImplementationOnce(async () => {
      expect(calls[0]).toContain("'pending'");
      throw new Error("process interrupted after pending commit");
    });
    const repository = createD1ScheduledExportRepository(store, archive);
    await expect(
      repository.put("tenant-a", descriptor(), textStream("{}"), claimToken),
    ).rejects.toThrow("process interrupted");
    expect(calls).toHaveLength(1);
    await repository.get("tenant-a", "artifact-1");
    if (repository.list === undefined) throw new Error("artifact list repository is not mounted");
    await repository.list("tenant-a", "schedule-1");
    expect(calls[1]).toContain("upload_state = 'complete'");
    expect(store.all).toBeDefined();
  });

  it("uses bounded multipart upload when a generated artifact exceeds one R2 part", async () => {
    const archive = multipartArchiveBucket();
    const repository = createD1ScheduledExportRepository(storingDatabase(), archive);
    const partSize = 5 * 1024 * 1024;

    const stored = await repository.put(
      "tenant-a",
      descriptor(),
      streamFromChunks([new Uint8Array(partSize - 1), new Uint8Array([1, 2])]),
      claimToken,
    );

    expect(stored.byteLength).toBe(partSize + 1);
    expect(archive.put).not.toHaveBeenCalled();
    expect(archive.uploadPart.mock.calls.map((call) => call[1].byteLength)).toEqual([partSize, 1]);
    expect(archive.complete).toHaveBeenCalledTimes(1);
  });

  it("uses one known-length put when a generated artifact is exactly one R2 part", async () => {
    const archive = archiveBucket();
    const repository = createD1ScheduledExportRepository(storingDatabase(), archive);
    const partSize = 5 * 1024 * 1024;

    const stored = await repository.put(
      "tenant-a",
      descriptor(),
      streamFromChunks([new Uint8Array(partSize)]),
      claimToken,
    );

    expect(stored.byteLength).toBe(partSize);
    expect(archive.put).toHaveBeenCalledTimes(1);
    expect(archive.put.mock.calls[0]?.[1]).toBeInstanceOf(Uint8Array);
  });

  it("uses bounded keyset queries for every API-facing collection", async () => {
    const queries: { sql: string; params: readonly unknown[] }[] = [];
    const boundedDatabase = database();
    boundedDatabase.all = (query) => {
      queries.push(query);
      return Promise.resolve([]);
    };
    const repository = createD1ScheduledExportRepository(boundedDatabase, archiveBucket());

    await repository.listSchedules("tenant-a", {
      limit: 51,
      after: "schedule-1",
    });
    await repository.listRuns("tenant-a", "schedule-1", {
      limit: 51,
      after: {
        periodEnd: "2026-08-02T00:00:00.000Z",
        periodKey: descriptor().periodKey,
      },
    });
    if (repository.list === undefined) {
      throw new Error("artifact list repository is not mounted");
    }
    await repository.list("tenant-a", "schedule-1", undefined, {
      limit: 51,
      after: {
        createdAt: descriptor().createdAt,
        artifactId: "artifact-1",
      },
    });

    expect(queries).toHaveLength(3);
    expect(queries[0]?.sql).toContain("schedule_id > ?2");
    expect(queries[0]?.sql).toContain("LIMIT ?3");
    expect(queries[0]?.params).toEqual(["tenant-a", "schedule-1", 51]);
    expect(queries[1]?.sql).toContain("period_end < ?3");
    expect(queries[1]?.sql).toContain("LIMIT ?5");
    expect(queries[1]?.params.at(-1)).toBe(51);
    expect(queries[2]?.sql).toContain("created_at < ?3");
    expect(queries[2]?.sql).toContain("LIMIT ?5");
    expect(queries[2]?.params.at(-1)).toBe(51);
  });
});

function descriptor(): ExportArtifactDescriptor {
  return {
    tenantId: "tenant-a",
    scheduleId: "schedule-1",
    periodKey: "2026-08-01T00:00:00.000Z/2026-08-02T00:00:00.000Z",
    kind: "json",
    filename: "scheduled.json",
    contentType: "application/json; charset=utf-8",
    createdAt: "2026-08-02T00:01:00.000Z",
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

function storingDatabase(): ExportPersistenceDatabase {
  return {
    ...database(),
    first(query) {
      if (query.sql.includes("SELECT tenant_id") && query.sql.includes("FROM export_artifact")) {
        return Promise.resolve(null);
      }
      if (query.sql.includes("RETURNING r2_key")) {
        return Promise.resolve({ r2_key: query.params[5] });
      }
      const [tenantId, artifactId, scheduleId, periodKey, kind, byteLength, r2Key] = query.params;
      return Promise.resolve({
        tenant_id: tenantId,
        artifact_id: artifactId,
        schedule_id: scheduleId,
        period_key: periodKey,
        kind,
        r2_key: r2Key,
        filename: descriptor().filename,
        content_type: descriptor().contentType,
        byte_length: byteLength,
        created_at: descriptor().createdAt,
      });
    },
  };
}

function multipartArchiveBucket(): R2Bucket & {
  put: ReturnType<typeof vi.fn>;
  uploadPart: ReturnType<typeof vi.fn>;
  complete: ReturnType<typeof vi.fn>;
} {
  let size = 0;
  const uploadPart = vi.fn((partNumber: number, value: Uint8Array) => {
    size += value.byteLength;
    return Promise.resolve({ partNumber, etag: `part-${String(partNumber)}` });
  });
  const complete = vi.fn(() => Promise.resolve({ size } as R2Object));
  const multipart = {
    key: "multipart",
    uploadId: "upload-1",
    uploadPart,
    abort: vi.fn(() => Promise.resolve()),
    complete,
  } satisfies R2MultipartUpload;
  return {
    ...archiveBucket(),
    put: vi.fn(() => Promise.reject(new Error("single put is not permitted"))),
    createMultipartUpload: vi.fn(() => Promise.resolve(multipart)),
    uploadPart,
    complete,
  } as unknown as R2Bucket & {
    put: ReturnType<typeof vi.fn>;
    uploadPart: ReturnType<typeof vi.fn>;
    complete: ReturnType<typeof vi.fn>;
  };
}

function archiveBucket(): R2Bucket & {
  put: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
} {
  return {
    put: vi.fn((_key: string, value: Parameters<R2Bucket["put"]>[1]) =>
      Promise.resolve({
        size: ArrayBuffer.isView(value) ? value.byteLength : 2,
      } as R2Object),
    ),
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
    createMultipartUpload: vi.fn(() => Promise.reject(new Error("not used"))),
    resumeMultipartUpload: vi.fn(() => {
      throw new Error("not used");
    }),
  } as unknown as R2Bucket & {
    put: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
}

function streamFromChunks(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}
