import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  createD1ScheduledExportRepository,
  type ExportPersistenceDatabase,
} from "../../src/features/exports/persistence";
import type { ExportArtifactDescriptor } from "../../src/features/exports/types";

declare module "cloudflare:test" {
  interface ProvidedEnv extends RootEnv {}
}

const prefix = "exports/tenant-stream-test/schedule-1/";

describe("scheduled export R2 persistence", () => {
  it("stores a generated stream whose length is not known before reading", async () => {
    const archive = env.ARCHIVE;
    if (archive === undefined) throw new Error("processor ARCHIVE binding is unavailable");
    const repository = createD1ScheduledExportRepository(database(), archive);
    const chunks = ['{"reports":[', '],"sources":[],"findings":[]}'];
    const expectedBytes = new TextEncoder().encode(chunks.join("")).byteLength;

    try {
      const stored = await repository.put(
        "tenant-stream-test",
        descriptor(),
        generatedStream(chunks),
        "00000000-0000-4000-8000-000000000001",
      );

      expect(stored.byteLength).toBe(expectedBytes);
      const objects = await archive.list({ prefix });
      expect(objects.objects).toHaveLength(1);
      expect(objects.objects[0]?.size).toBe(expectedBytes);
    } finally {
      const objects = await archive.list({ prefix });
      if (objects.objects.length > 0) {
        await archive.delete(objects.objects.map(({ key }) => key));
      }
    }
  });
});

function descriptor(): ExportArtifactDescriptor {
  return {
    tenantId: "tenant-stream-test",
    scheduleId: "schedule-1",
    periodKey: "2026-08-01T00:00:00.000Z/2026-08-02T00:00:00.000Z",
    kind: "json",
    filename: "scheduled.json",
    contentType: "application/json; charset=utf-8",
    createdAt: "2026-08-02T00:01:00.000Z",
  };
}

function generatedStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      const chunk = chunks[index];
      if (chunk === undefined) {
        controller.close();
        return;
      }
      index += 1;
      controller.enqueue(encoder.encode(chunk));
    },
  });
}

function database(): ExportPersistenceDatabase {
  let pending: Record<string, unknown> | null = null;
  return {
    all: () => Promise.resolve([]),
    first(query) {
      if (query.sql.includes("INSERT INTO export_artifact")) {
        const [
          tenantId,
          artifactId,
          scheduleId,
          periodKey,
          kind,
          r2Key,
          filename,
          contentType,
          createdAt,
        ] = query.params;
        pending = {
          tenant_id: tenantId,
          artifact_id: artifactId,
          schedule_id: scheduleId,
          period_key: periodKey,
          kind,
          r2_key: r2Key,
          filename,
          content_type: contentType,
          byte_length: null,
          created_at: createdAt,
        };
        return Promise.resolve({ r2_key: r2Key });
      }
      if (query.sql.includes("UPDATE export_artifact") && pending !== null) {
        const [tenantId, artifactId, scheduleId, periodKey, kind, byteLength, r2Key] = query.params;
        if (
          pending.tenant_id !== tenantId ||
          pending.artifact_id !== artifactId ||
          pending.schedule_id !== scheduleId ||
          pending.period_key !== periodKey ||
          pending.kind !== kind ||
          pending.r2_key !== r2Key
        ) {
          return Promise.resolve(null);
        }
        return Promise.resolve({ ...pending, byte_length: byteLength });
      }
      throw new Error("unexpected export artifact query");
    },
    batch: () => Promise.resolve([]),
  };
}
