import { describe, expect, it, vi } from "vitest";

import type { IngestAddressDirectory } from "../../src/ingest/addressing";
import type { DurableInboxDirectoryAdapter } from "../../src/ingest/durable-inbox/state-machine";
import type { IngestMessage } from "../../src/shared/types";
import { PermanentQueueFailure } from "../../src/storage/queue-consumer";
import { createRecipientResolvingProcessor } from "../../src/storage/recipient-resolver";
import { createProcessorHandler } from "../../src/workers/processor";

const token = "000102030405060708090a0b0c0d0e0f1011121314151617";
const message: IngestMessage = {
  tenantId: "default",
  r2Key: "raw/unknown/2026-08-20/01ARZ3NDEKTSV4RRFFQ69G5FAV.eml",
  reportTypeHint: "unknown",
  envelopeFrom: "reporter@example.invalid",
  envelopeTo: `${token}@reports.example.invalid`,
  messageId: null,
  receivedAt: "2026-08-20T00:00:00.000Z",
  rawSize: 42,
  sha256: "a".repeat(64),
  recipientIdentity: {
    kind: "central-token",
    reportToken: token,
    recipientDomain: "reports.example.invalid",
  },
};

describe("processor recipient resolution boundary", () => {
  it("re-resolves and requires the exact stamped authority before processing", async () => {
    const process = vi.fn(() => Promise.resolve());
    const clearPreResolution = vi.fn(() => Promise.resolve());
    const stamped = { ...message, admissionAuthority: authority("tenant-a", "a") };
    const processor = createRecipientResolvingProcessor({
      processor: { process },
      directory: directory({ status: "unknown" }),
      authorityDirectory: authorityDirectory({
        status: "resolved",
        authority: authority("tenant-a", "a"),
      }),
      reportingDomain: "reports.example.invalid",
      recordPreResolution: () => Promise.resolve(),
      clearPreResolution,
    });

    await processor.process(stamped, 2);

    expect(process).toHaveBeenCalledWith({ ...stamped, tenantId: "tenant-a" }, 2);
    expect(clearPreResolution).toHaveBeenCalledWith(stamped);
  });

  it.each([
    ["tenant moved", authority("tenant-b", "a")],
    ["recipient moved", { ...authority("tenant-a", "a"), recipientId: "other" }],
    ["revision moved", authority("tenant-a", "b")],
  ])("fails closed when the stamped authority %s", async (_description, current) => {
    const recordPreResolution = vi.fn(() => Promise.resolve());
    const process = vi.fn();
    const processor = createRecipientResolvingProcessor({
      processor: { process },
      directory: directory({ status: "unknown" }),
      authorityDirectory: authorityDirectory({ status: "resolved", authority: current }),
      reportingDomain: "reports.example.invalid",
      recordPreResolution,
      clearPreResolution: () => Promise.resolve(),
    });

    await expect(
      processor.process({ ...message, admissionAuthority: authority("tenant-a", "a") }, 1),
    ).rejects.toMatchObject({ code: "ingest-recipient-ambiguous" });
    expect(recordPreResolution).toHaveBeenCalledWith(expect.anything(), "ambiguous");
    expect(process).not.toHaveBeenCalled();
  });

  it("keeps stamped authority lookup failure on the Queue retry budget", async () => {
    const processor = createRecipientResolvingProcessor({
      processor: { process: vi.fn() },
      directory: directory({ status: "unknown" }),
      authorityDirectory: authorityDirectory({ status: "unavailable" }),
      reportingDomain: "reports.example.invalid",
      recordPreResolution: () => Promise.resolve(),
      clearPreResolution: () => Promise.resolve(),
    });

    await expect(
      processor.process({ ...message, admissionAuthority: authority("tenant-a", "a") }, 1),
    ).rejects.toThrow("authority re-resolution is unavailable");
  });
  it("uses the directory tenant before processing the archived report", async () => {
    const process = vi.fn(() => Promise.resolve());
    const clearPreResolution = vi.fn(() => Promise.resolve());
    const processor = createRecipientResolvingProcessor({
      processor: { process },
      directory: directory({
        status: "resolved",
        tenantId: "tenant-a",
        policyDomain: "policy.example.invalid",
        ingestMode: "central",
      }),
      reportingDomain: "reports.example.invalid",
      recordPreResolution: () => Promise.resolve(),
      clearPreResolution,
    });

    await processor.process(message, 2);

    expect(process).toHaveBeenCalledWith({ ...message, tenantId: "tenant-a" }, 2);
    expect(clearPreResolution).toHaveBeenCalledWith(message);
    expect(process.mock.invocationCallOrder[0]).toBeLessThan(
      clearPreResolution.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("keeps directory unavailability retryable", async () => {
    const processor = createRecipientResolvingProcessor({
      processor: { process: vi.fn() },
      directory: directory({ status: "unavailable", detail: "D1 unavailable" }),
      reportingDomain: "reports.example.invalid",
      recordPreResolution: () => Promise.resolve(),
      clearPreResolution: () => Promise.resolve(),
    });

    await expect(processor.process(message, 1)).rejects.toThrow("D1 unavailable");
  });

  it.each(["unknown", "inactive", "removed", "ambiguous"] as const)(
    "records and then dead-letters the permanent %s directory outcome",
    async (status) => {
      const recordPreResolution = vi.fn(() => Promise.resolve());
      const processor = createRecipientResolvingProcessor({
        processor: { process: vi.fn() },
        directory: directory({ status }),
        reportingDomain: "reports.example.invalid",
        recordPreResolution,
        clearPreResolution: () => Promise.resolve(),
      });

      let failure: unknown;
      try {
        await processor.process(message, 1);
      } catch (error: unknown) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(PermanentQueueFailure);
      expect(failure).toMatchObject({ code: `ingest-recipient-${status}` });
      expect(recordPreResolution).toHaveBeenCalledWith(message, status);
    },
  );

  it("keeps a failed pre-resolution lifecycle write retryable", async () => {
    const processor = createRecipientResolvingProcessor({
      processor: { process: vi.fn() },
      directory: directory({ status: "unknown" }),
      reportingDomain: "reports.example.invalid",
      recordPreResolution: () => Promise.reject(new Error("lifecycle unavailable")),
      clearPreResolution: () => Promise.resolve(),
    });

    let failure: unknown;
    try {
      await processor.process(message, 1);
    } catch (error: unknown) {
      failure = error;
    }
    expect(failure).toEqual(new Error("lifecycle unavailable"));
    expect(failure).not.toBeInstanceOf(PermanentQueueFailure);
  });

  it("keeps post-processing stale-global-row cleanup failure retryable", async () => {
    const process = vi.fn(() => Promise.resolve());
    const processor = createRecipientResolvingProcessor({
      processor: { process },
      directory: directory({
        status: "resolved",
        tenantId: "tenant-a",
        policyDomain: "policy.example.invalid",
        ingestMode: "central",
      }),
      reportingDomain: "reports.example.invalid",
      recordPreResolution: () => Promise.resolve(),
      clearPreResolution: () => Promise.reject(new Error("lifecycle unavailable")),
    });

    await expect(processor.process(message, 1)).rejects.toThrow("lifecycle unavailable");
    expect(process).toHaveBeenCalledOnce();
  });

  it("holds the processing lease until tenant processing commits and lifecycle cleanup completes", async () => {
    const order: string[] = [];
    const processor = createRecipientResolvingProcessor({
      processor: {
        process: () => {
          order.push("process");
          return Promise.resolve();
        },
      },
      directory: directory({
        status: "resolved",
        tenantId: "tenant-a",
        policyDomain: "policy.example.invalid",
        ingestMode: "central",
      }),
      reportingDomain: "reports.example.invalid",
      recordPreResolution: () => Promise.resolve(),
      claimPreResolution: () => {
        order.push("claim");
        return Promise.resolve({ status: "claimed", claimToken: "claim-a", expiresAt: 1_000 });
      },
      releasePreResolution: () => {
        order.push("release");
        return Promise.resolve();
      },
      clearPreResolution: () => {
        order.push("clear");
        return Promise.resolve();
      },
    });

    await processor.process(message, 1);

    expect(order).toEqual(["claim", "process", "clear"]);
  });

  it("releases a processing lease after a retryable tenant-processing failure", async () => {
    const releasePreResolution = vi.fn(() => Promise.resolve());
    const processor = createRecipientResolvingProcessor({
      processor: { process: () => Promise.reject(new Error("storage unavailable")) },
      directory: directory({
        status: "resolved",
        tenantId: "tenant-a",
        policyDomain: "policy.example.invalid",
        ingestMode: "central",
      }),
      reportingDomain: "reports.example.invalid",
      recordPreResolution: () => Promise.resolve(),
      claimPreResolution: () =>
        Promise.resolve({ status: "claimed", claimToken: "claim-a", expiresAt: 1_000 }),
      releasePreResolution,
      clearPreResolution: () => Promise.resolve(),
    });

    await expect(processor.process(message, 1)).rejects.toThrow("storage unavailable");
    expect(releasePreResolution).toHaveBeenCalledWith(message, "claim-a");
  });

  it("records explicit not-assessable inbound shapes through main and dead-letter queues without report lifecycle writes", async () => {
    const database = lifecycleDatabase();
    const handler = createProcessorHandler();
    for (const queue of ["ingest", "ingest-dlq"]) {
      const item = queueMessage({
        kind: "inbound-not-assessable",
        tenantId: "tenant-a",
        receiptId: "unknown-shape-a",
        receivingChannelId: "a".repeat(32),
        receivedAt: "2026-09-06T00:00:00.000Z",
        reason: "no-evaluable-evidence",
      });
      await handler.queue(queueBatch(queue, item), processorEnvironment(database.binding));
      expect(item.ack).toHaveBeenCalledOnce();
      expect(item.retry).not.toHaveBeenCalled();
    }
    expect(database.qualityWrites).toHaveLength(2);
    expect(database.qualityWrites[0]).toContain("not-assessable");
    expect(database.qualityWrites[0]).toContain("no-evaluable-evidence");
    expect(database.qualityWrites[0]?.at(-1)).toBeNull();
    expect(database.qualityWrites[1]?.at(-1)).toBeNull();
    expect(database.tenantLifecycleSql).toEqual([]);
    expect(database.preResolutionKeys).toEqual([]);
  });

  it("uses only the global lifecycle across the main-queue and pre-resolution DLQ boundary", async () => {
    const database = lifecycleDatabase();
    const deadLetters: unknown[] = [];
    const handler = createProcessorHandler({
      deadLetterSink: () => ({
        send(envelope) {
          deadLetters.push(envelope);
          return Promise.resolve();
        },
      }),
    });
    const env = processorEnvironment(database.binding);
    const mainMessage = queueMessage(message);

    await handler.queue(queueBatch("ingest", mainMessage), env);

    expect(mainMessage.ack).toHaveBeenCalledOnce();
    expect(mainMessage.retry).not.toHaveBeenCalled();
    expect(deadLetters).toHaveLength(1);
    expect(database.preResolutionKeys).toEqual([message.r2Key]);
    expect(database.tenantLifecycleSql).toEqual([]);

    const dlqMessage = queueMessage(deadLetters[0]);
    await handler.queue(queueBatch("ingest-dlq", dlqMessage), env);

    expect(dlqMessage.ack).toHaveBeenCalledOnce();
    expect(dlqMessage.retry).not.toHaveBeenCalled();
    expect(database.preResolutionKeys).toEqual([message.r2Key]);
    expect(database.tenantLifecycleSql).toEqual([]);
  });
});

function directory(
  result: Awaited<ReturnType<IngestAddressDirectory["resolve"]>>,
): IngestAddressDirectory {
  return { resolve: () => Promise.resolve(result) };
}

function authority(tenantId: string, revisionSeed: string) {
  return {
    tenantId,
    recipientId: `central-token:${token}`,
    revision: `ingest-address-v1:${revisionSeed.repeat(64)}`,
  };
}

function authorityDirectory(
  result: Awaited<ReturnType<DurableInboxDirectoryAdapter["resolveExact"]>>,
): DurableInboxDirectoryAdapter {
  return { resolveExact: () => Promise.resolve(result) };
}

function queueMessage(body: unknown): Message {
  return {
    id: crypto.randomUUID(),
    timestamp: new Date("2026-08-20T00:00:01.000Z"),
    body,
    attempts: 1,
    ack: vi.fn(),
    retry: vi.fn(),
  };
}

function queueBatch(queue: string, queuedMessage: Message): MessageBatch {
  return {
    queue,
    messages: [queuedMessage],
    metadata: { metrics: { backlogCount: 1, backlogBytes: 42 } },
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  };
}

function lifecycleDatabase() {
  const preResolutionKeys: string[] = [];
  const tenantLifecycleSql: string[] = [];
  const qualityWrites: unknown[][] = [];
  const binding = {
    prepare(sql: string) {
      let params: readonly unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          params = values;
          return statement;
        },
        all() {
          if (sql.includes("AS lease_count"))
            return Promise.resolve({
              results: [{ lease_count: 0, lifecycle_count: preResolutionKeys.length }],
            });
          if (sql.includes("pre_resolution_processing_lease"))
            return Promise.resolve({ results: [] });
          if (sql.includes("FROM ingest_address")) return Promise.resolve({ results: [] });
          throw new Error(`unexpected D1 all: ${sql}`);
        },
        run() {
          if (sql.includes("INSERT INTO inbound_assessability")) {
            qualityWrites.push([...params]);
            return Promise.resolve({ meta: { changes: 1 } });
          }
          if (sql.includes("INSERT INTO pre_resolution_ingest_archive")) {
            const key = String(params[0]);
            const changes = preResolutionKeys.includes(key) ? 0 : 1;
            if (changes === 1) preResolutionKeys.push(key);
            return Promise.resolve({ meta: { changes } });
          }
          if (sql.includes("ingest_triage") || sql.includes("ingest_receipt_event")) {
            tenantLifecycleSql.push(sql);
            return Promise.resolve({ meta: { changes: 1 } });
          }
          throw new Error(`unexpected D1 run: ${sql}`);
        },
      };
      return statement;
    },
  };
  return {
    binding: binding as unknown as D1Database,
    preResolutionKeys,
    tenantLifecycleSql,
    qualityWrites,
  };
}

function processorEnvironment(database: D1Database): Cloudflare.ProcessorEnv {
  return {
    DB: database,
    REPORTING_DOMAIN: "reports.example.invalid",
    DNS_RESOLVER_PRIMARY: "https://resolver-primary.example.invalid/dns-query",
    DNS_RESOLVER_SECONDARY: "https://resolver-secondary.example.invalid/dns-query",
    MAX_RAW_REPORT_BYTES: "1048576",
    MAX_DECOMPRESSED_BYTES: "4194304",
    ARCHIVE: {},
    CACHE: {},
    REFERENCE_DATA: {},
    ANALYTICS: { writeDataPoint: vi.fn() },
  } as unknown as Cloudflare.ProcessorEnv;
}
