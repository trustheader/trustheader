import { describe, expect, it, vi } from "vitest";
import {
  EXPORT_PAYLOAD_SWEEP_LIMIT,
  sweepUnreachableExportPayloads,
} from "../../../src/features/exports/payload-sweep";

const now = new Date("2026-09-25T12:00:00.000Z");
const old = new Date("2026-09-23T12:00:00.000Z");
const key = `exports/tenant-a/schedule-1/period/token/json-${"a".repeat(64)}`;

function harness(keys = [key], references: string[] = []) {
  const deleted: string[] = [];
  const cache = new Map<string, string>();
  const archive = {
    list: vi.fn(async ({ cursor }: { cursor?: string } = {}) => ({
      objects: keys
        .slice(
          cursor === undefined ? 0 : Number(cursor),
          (cursor === undefined ? 0 : Number(cursor)) + EXPORT_PAYLOAD_SWEEP_LIMIT,
        )
        .map((item) => ({ key: item, uploaded: old })),
      truncated:
        (cursor === undefined ? 0 : Number(cursor)) + EXPORT_PAYLOAD_SWEEP_LIMIT < keys.length,
      cursor: String((cursor === undefined ? 0 : Number(cursor)) + EXPORT_PAYLOAD_SWEEP_LIMIT),
    })),
    delete: vi.fn(async (item: string) => {
      deleted.push(item);
    }),
  };
  const database = {
    prepare: vi.fn((_sql: string) => ({
      bind: (item: string) => ({
        first: async () => (references.includes(item) ? { present: 1 } : null),
      }),
    })),
  };
  const kv = {
    get: vi.fn(async (item: string) => cache.get(item) ?? null),
    put: vi.fn(async (item: string, value: string) => {
      cache.set(item, value);
    }),
    delete: vi.fn(async (item: string) => {
      cache.delete(item);
    }),
  };
  return { archive, database, kv, deleted };
}

describe("unreachable export payload sweep", () => {
  it("keeps a key referenced by any tenant, including a pending row", async () => {
    const h = harness([key], [key]);
    const result = await sweepUnreachableExportPayloads({
      archive: h.archive as unknown as R2Bucket,
      database: h.database as unknown as D1Database,
      cache: h.kv as unknown as KVNamespace,
      now,
    });
    expect(result.referenced).toBe(1);
    expect(h.deleted).toEqual([]);
    expect(h.database.prepare.mock.calls[0]).toBeDefined();
    expect(String(h.database.prepare.mock.calls[0]?.[0])).not.toContain("tenant_id");
  });

  it("deletes an old unreferenced export payload", async () => {
    const h = harness();
    const result = await sweepUnreachableExportPayloads({
      archive: h.archive as unknown as R2Bucket,
      database: h.database as unknown as D1Database,
      cache: h.kv as unknown as KVNamespace,
      now,
    });
    expect(result.deleted).toBe(1);
    expect(h.deleted).toEqual([key]);
  });

  it("counts a delete failure and retries it on the next run", async () => {
    const h = harness();
    h.archive.delete.mockRejectedValueOnce(new Error("R2 unavailable"));
    expect(
      (
        await sweepUnreachableExportPayloads({
          archive: h.archive as unknown as R2Bucket,
          database: h.database as unknown as D1Database,
          cache: h.kv as unknown as KVNamespace,
          now,
        })
      ).failed,
    ).toBe(1);
    expect(
      (
        await sweepUnreachableExportPayloads({
          archive: h.archive as unknown as R2Bucket,
          database: h.database as unknown as D1Database,
          cache: h.kv as unknown as KVNamespace,
          now,
        })
      ).deleted,
    ).toBe(1);
  });

  it("keeps young, non-export and malformed keys", async () => {
    const h = harness([key, "other/old", "exports/tenant-a/bad"]);
    h.archive.list.mockResolvedValueOnce({
      objects: [
        { key, uploaded: new Date("2026-09-25T11:59:00Z") },
        { key: "other/old", uploaded: old },
        { key: "exports/tenant-a/bad", uploaded: old },
      ],
      truncated: false,
      cursor: "3",
    });
    const result = await sweepUnreachableExportPayloads({
      archive: h.archive as unknown as R2Bucket,
      database: h.database as unknown as D1Database,
      cache: h.kv as unknown as KVNamespace,
      now,
    });
    expect(result).toMatchObject({ listed: 3, tooYoung: 1, deleted: 0 });
    expect(h.deleted).toEqual([]);
  });

  it("limits each run and resumes at its saved cursor", async () => {
    const keys = Array.from({ length: EXPORT_PAYLOAD_SWEEP_LIMIT + 1 }, (_, index) =>
      key.replace("token/", `token${String(index)}/`),
    );
    const h = harness(keys);
    const first = await sweepUnreachableExportPayloads({
      archive: h.archive as unknown as R2Bucket,
      database: h.database as unknown as D1Database,
      cache: h.kv as unknown as KVNamespace,
      now,
    });
    const second = await sweepUnreachableExportPayloads({
      archive: h.archive as unknown as R2Bucket,
      database: h.database as unknown as D1Database,
      cache: h.kv as unknown as KVNamespace,
      now,
    });
    expect(first.listed).toBe(EXPORT_PAYLOAD_SWEEP_LIMIT);
    expect(second.listed).toBe(1);
    expect(h.deleted).toHaveLength(keys.length);
    expect(h.archive.list.mock.calls[1]?.[0]?.cursor).toBe(String(EXPORT_PAYLOAD_SWEEP_LIMIT));
  });

  it("leaves the cursor and objects intact when R2 listing fails", async () => {
    const h = harness();
    h.archive.list.mockRejectedValueOnce(new Error("R2 list unavailable"));
    const result = await sweepUnreachableExportPayloads({
      archive: h.archive as unknown as R2Bucket,
      database: h.database as unknown as D1Database,
      cache: h.kv as unknown as KVNamespace,
      now,
    });
    expect(result.failed).toBe(1);
    expect(h.deleted).toEqual([]);
    expect(h.kv.put).not.toHaveBeenCalled();
    expect(h.kv.delete).not.toHaveBeenCalled();
  });
});
