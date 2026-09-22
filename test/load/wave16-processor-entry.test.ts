import { describe, expect, it, vi } from "vitest";

import {
  createInvocationMeasurement,
  createMeasuredProcessorEnvironment,
  invocationMeasurementLog,
} from "../../scripts/load/wave16-processor-entry";

describe("Wave 16 processor measurement", () => {
  it("counts isolated binding calls and aggregates available D1 result metadata", async () => {
    const meta = {
      rows_read: 4,
      rows_written: 3,
      duration: 1.5,
      changes: 2,
      total_attempts: 1,
    };
    const statement = {
      bind: vi.fn(() => statement),
      all: vi.fn(() => Promise.resolve({ success: true, results: [], meta })),
      first: vi.fn(() => Promise.resolve({ value: "first-row-has-no-meta" })),
    };
    const database = {
      prepare: vi.fn(() => statement),
      batch: vi.fn(() =>
        Promise.resolve([
          { success: true, results: [], meta },
          { success: true, results: [], meta: { ...meta, total_attempts: 2 } },
        ]),
      ),
    };
    const archive = { get: vi.fn(() => Promise.resolve(null)), put: vi.fn() };
    const reference = { get: vi.fn(() => Promise.resolve(null)) };
    const cache = { get: vi.fn(() => Promise.resolve(null)), put: vi.fn() };
    const ingestQueue = { send: vi.fn(() => Promise.resolve()) };
    const ingestDlq = { send: vi.fn(() => Promise.resolve()) };
    const measurement = createInvocationMeasurement();
    const measured = createMeasuredProcessorEnvironment(
      {
        DB: database,
        ARCHIVE: archive,
        REFERENCE_DATA: reference,
        CACHE: cache,
        INGEST_QUEUE: ingestQueue,
        INGEST_DLQ: ingestDlq,
      } as unknown as Cloudflare.ProcessorEnv,
      measurement,
    );

    const prepared = measured.DB.prepare("SELECT 1").bind();
    await prepared.all();
    await prepared.first();
    await measured.DB.batch([prepared, measured.DB.prepare("SELECT 2")]);
    await measured.ARCHIVE.get("object");
    await measured.ARCHIVE.put("object", "value");
    await measured.REFERENCE_DATA.get("object");
    await measured.CACHE.get("key");
    await measured.CACHE.put("key", "value");
    await measured.INGEST_QUEUE.send({});
    await measured.INGEST_DLQ.send({});

    expect(database.batch).toHaveBeenCalledWith([statement, statement]);
    expect(measurement).toEqual({
      d1BindingCalls: 3,
      d1MetaResults: 3,
      d1MetaUnavailableCalls: 1,
      d1RowsRead: 12,
      d1RowsWritten: 9,
      d1DurationMs: 4.5,
      d1Changes: 6,
      d1TotalAttempts: 4,
      r2BindingCalls: 3,
      kvBindingCalls: 2,
      queueBindingCalls: 2,
    });
  });

  it("formats one measurement record with batch attempts and the measured total", () => {
    const measurement = createInvocationMeasurement();
    measurement.d1BindingCalls = 3;
    measurement.r2BindingCalls = 2;
    measurement.kvBindingCalls = 1;
    measurement.queueBindingCalls = 1;
    const batch = {
      queue: "wave16-test-ingest",
      messages: [{ attempts: 1 }, { attempts: 3 }],
    } as unknown as MessageBatch;

    expect(
      invocationMeasurementLog(batch, measurement, new Date("2027-03-04T05:06:07Z")),
    ).toMatchObject({
      timestamp: "2027-03-04T05:06:07.000Z",
      event: "wave16.measurement",
      queue: "wave16-test-ingest",
      batchSize: 2,
      deliveryAttempts: [1, 3],
      measuredBindingSubrequests: 7,
    });
  });
});
