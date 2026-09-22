import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class MockDurableObject {
    protected readonly ctx: { readonly storage: unknown };

    constructor(ctx: { readonly storage: unknown }, _env: unknown) {
      this.ctx = ctx;
    }
  },
}));

import {
  createD1InboundExtractionCounter,
  recordInboundExtractionRejectionFailOpen,
} from "../../../src/ingest/inbound/extraction-counter";
import {
  INBOUND_EXTRACTION_COUNTER_ATTEMPTS_PER_MINUTE,
  InboundExtractionCounterState,
} from "../../../src/ingest/inbound/extraction-counter-state";
import {
  attachInboundExtractionDiagnostic,
  diagnosticForError,
  initialInboundExtractionDiagnosticState,
  observeInboundExtractionLine,
  readInboundExtractionDiagnostic,
} from "../../../src/ingest/inbound/extraction-diagnostic";

const reason = "inbound-non-message-part-too-large" as const;
const bucketStart = "2026-09-08T12:34:00.000Z";

describe("inbound extraction diagnostic", () => {
  it("uses only the parser boundary and header phases for structural observations", () => {
    let state = initialInboundExtractionDiagnosticState();
    state = observeInboundExtractionLine(
      state,
      "Content-Type: multipart/mixed; boundary=shape-boundary",
      { phase: "outer" },
    );
    expect(state).toMatchObject({
      contentTypeClass: "multipart",
      wrapperClassification: "multipart",
      nestingDepth: 1,
    });

    state = observeInboundExtractionLine(state, "--body-looking-line", {
      phase: "parts",
      boundary: "shape-boundary",
    });
    expect(state.partOrdinal).toBeNull();

    state = observeInboundExtractionLine(state, "--shape-boundary", {
      phase: "parts",
      boundary: "shape-boundary",
    });
    expect(state).toMatchObject({ partOrdinal: 1, sizeBucket: "zero" });

    state = observeInboundExtractionLine(state, "Content-Type: message/rfc822", {
      phase: "part-headers",
      boundary: "shape-boundary",
    });
    expect(state).toMatchObject({
      contentTypeClass: "message",
      wrapperClassification: "multipart-message-rfc822",
      nestingDepth: 2,
    });

    const bodyLikeHeader = observeInboundExtractionLine(
      state,
      "Content-Type: application/octet-stream; filename=sender-controlled-name",
      { phase: "parts", boundary: "shape-boundary" },
    );
    expect(bodyLikeHeader.contentTypeClass).toBe("message");
    expect(bodyLikeHeader.partOrdinal).toBe(1);

    const error = new Error(reason);
    const diagnostic = diagnosticForError(error, bodyLikeHeader);
    expect(diagnostic).toEqual({
      reason,
      partOrdinal: 1,
      contentTypeClass: "message",
      sizeBucket: "under-1kib",
      wrapperClassification: "multipart-message-rfc822",
      totalPartCount: null,
      nestingDepth: 2,
    });
    expect(JSON.stringify(diagnostic)).not.toContain("shape-boundary");
  });

  it("attaches a closed diagnostic without changing error identity or enumerable fields", () => {
    const error = new Error(reason);
    const state = observeInboundExtractionLine(
      initialInboundExtractionDiagnosticState(),
      "--shape-boundary",
      { phase: "parts", boundary: "shape-boundary" },
    );
    const diagnostic = diagnosticForError(error, state);
    expect(attachInboundExtractionDiagnostic(error, diagnostic)).toBe(error);
    expect(readInboundExtractionDiagnostic(error)).toEqual(diagnostic);
    expect(Object.keys(error)).toEqual([]);
    expect(JSON.stringify(error)).not.toContain("shape-boundary");

    const unknown = new Error("sender-controlled text");
    const before = Object.getOwnPropertySymbols(unknown);
    expect(attachInboundExtractionDiagnostic(unknown, diagnosticForError(unknown, state))).toBe(
      unknown,
    );
    expect(readInboundExtractionDiagnostic(unknown)).toBeNull();
    expect(Object.getOwnPropertySymbols(unknown)).toEqual(before);
  });
});

describe("inbound extraction counter", () => {
  it("writes one bounded count-only upsert after one durable reservation", async () => {
    const run = vi.fn(async () => undefined);
    const bind = vi.fn(() => ({ run }));
    const prepare = vi.fn(() => ({ bind }));
    const state = { reserve: vi.fn(async () => ({ reserved: true, bucketStart })) };
    const counter = createD1InboundExtractionCounter({
      database: { prepare } as unknown as D1Database,
      state,
    });

    await expect(counter.record(" tenant-shape ", reason)).resolves.toBe("recorded");

    expect(state.reserve).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledOnce();
    expect(bind).toHaveBeenCalledOnce();
    expect(bind).toHaveBeenCalledWith("tenant-shape", bucketStart, reason);
    expect(run).toHaveBeenCalledOnce();
    const serialized = JSON.stringify(prepare.mock.calls);
    expect(serialized).not.toMatch(/filename|boundary|subject|address|body|raw/i);
  });

  it("keeps a capacity-exhausted reservation path read-only", async () => {
    const prepare = vi.fn();
    const state = { reserve: vi.fn(async () => ({ reserved: false, bucketStart })) };
    const counter = createD1InboundExtractionCounter({
      database: { prepare } as unknown as D1Database,
      state,
    });

    await expect(counter.record("tenant-shape", reason)).resolves.toBe("capacity-exhausted");
    await expect(
      recordInboundExtractionRejectionFailOpen({
        counter,
        tenantId: "tenant-shape",
        reason,
      }),
    ).resolves.toBe("capacity-exhausted");

    expect(state.reserve).toHaveBeenCalledTimes(2);
    expect(prepare).not.toHaveBeenCalled();
  });

  it("does not retry a failed D1 write after consuming its reservation", async () => {
    const run = vi.fn(async () => {
      throw new Error("D1 unavailable");
    });
    const prepare = vi.fn(() => ({ bind: vi.fn(() => ({ run })) }));
    const state = { reserve: vi.fn(async () => ({ reserved: true, bucketStart })) };
    const outcome = await recordInboundExtractionRejectionFailOpen({
      counter: createD1InboundExtractionCounter({
        database: { prepare } as unknown as D1Database,
        state,
      }),
      tenantId: "tenant-shape",
      reason,
      timeoutMs: 20,
    });

    expect(outcome).toBe("failed");
    expect(state.reserve).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
  });

  it("turns synchronous, rejected, and never-resolving recorders into fail-open outcomes", async () => {
    await expect(
      recordInboundExtractionRejectionFailOpen({
        counter: {
          record: () => {
            throw new Error("sync recorder failure");
          },
        },
        tenantId: "tenant-shape",
        reason,
      }),
    ).resolves.toBe("failed");

    await expect(
      recordInboundExtractionRejectionFailOpen({
        counter: {
          record: async () => Promise.reject(new Error("async recorder failure")),
        },
        tenantId: "tenant-shape",
        reason,
      }),
    ).resolves.toBe("failed");

    vi.useFakeTimers();
    try {
      const pending = recordInboundExtractionRejectionFailOpen({
        counter: { record: () => new Promise<"recorded">(() => undefined) },
        tenantId: "tenant-shape",
        reason,
        timeoutMs: 5,
      });
      await vi.advanceTimersByTimeAsync(5);
      await expect(pending).resolves.toBe("timed-out");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("inbound extraction counter Durable Object", () => {
  it("keeps the per-minute cap across a fresh instance and starts a new minute", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(bucketStart));
    const database = new DatabaseSync(":memory:");
    const sql = sqlStorage(database);
    const state = durableState(sql);
    try {
      const first = new InboundExtractionCounterState(state, {} as Cloudflare.IngestEnv);
      for (let index = 0; index < INBOUND_EXTRACTION_COUNTER_ATTEMPTS_PER_MINUTE; index += 1) {
        await expect(first.reserve()).resolves.toEqual({ reserved: true, bucketStart });
      }

      const evictedAndRecreated = new InboundExtractionCounterState(
        state,
        {} as Cloudflare.IngestEnv,
      );
      const beforeCap = sql.mutations;
      await expect(evictedAndRecreated.reserve()).resolves.toEqual({
        reserved: false,
        bucketStart,
      });
      expect(sql.mutations).toBe(beforeCap);

      vi.setSystemTime(new Date("2026-09-08T12:35:00.000Z"));
      await expect(evictedAndRecreated.reserve()).resolves.toEqual({
        reserved: true,
        bucketStart: "2026-09-08T12:35:00.000Z",
      });
      expect(
        database
          .prepare(
            "SELECT bucket_start, attempt_count FROM inbound_extraction_counter_minute ORDER BY bucket_start",
          )
          .all(),
      ).toEqual([
        { bucket_start: 1_788_870_840_000, attempt_count: 60 },
        { bucket_start: 1_788_870_900_000, attempt_count: 1 },
      ]);
    } finally {
      database.close();
      vi.useRealTimers();
    }
  });
});

function sqlStorage(database: DatabaseSync): {
  readonly mutations: number;
  exec<T>(query: string, ...parameters: SQLInputValue[]): { toArray(): T[] };
} {
  let mutations = 0;
  return {
    get mutations() {
      return mutations;
    },
    exec<T>(query: string, ...parameters: SQLInputValue[]) {
      const statement = database.prepare(query);
      if (/^\s*SELECT\b/iu.test(query)) {
        return { toArray: () => statement.all(...parameters) as T[] };
      }
      mutations += 1;
      statement.run(...parameters);
      return { toArray: () => [] };
    },
  };
}

function durableState(sql: {
  exec<T>(query: string, ...parameters: SQLInputValue[]): { toArray(): T[] };
}): DurableObjectState {
  return {
    storage: {
      sql,
      transactionSync<T>(callback: () => T): T {
        return callback();
      },
    },
  } as unknown as DurableObjectState;
}
