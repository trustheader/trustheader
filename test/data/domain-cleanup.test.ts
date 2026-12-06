import { describe, expect, it, vi } from "vitest";

import {
  cleanupCandidate,
  createD1DomainCleanupStore,
  processCleanupCandidate,
  type DomainCleanupStore,
} from "../../src/data/domain-cleanup";

describe("domain authorization cleanup store", () => {
  it("removes the domain and durably upserts a pending cleanup candidate in one batch", async () => {
    const batch = vi.fn(() =>
      Promise.resolve([
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
      ]),
    );
    const prepare = vi.fn((sql: string) => {
      const statement = { sql, bind: vi.fn(() => statement), all: vi.fn(), first: vi.fn() };
      return statement;
    });
    const store = createD1DomainCleanupStore({ prepare, batch } as never);

    await expect(
      store.removeAndEnqueue("tenant-a", "example.invalid", {
        recordName: "example.invalid._report._dmarc.reports.example.invalid",
        recordValue: "v=DMARC1;",
        policyDomain: "example.invalid",
        reportingDomain: "reports.example.invalid",
        now: "2026-08-19T00:00:00.000Z",
      }),
    ).resolves.toBe(true);
    // The snapshot purge runs in batches of its own first; the domain delete and the cleanup
    // enqueue are in exactly one batch, the last, so they commit or fail together.
    const batches = (batch.mock.calls as unknown as [{ sql: string }[]][]).map(([statements]) =>
      statements.map((statement) => statement.sql),
    );
    const holding = (pattern: RegExp) =>
      batches.flatMap((statements, index) =>
        statements.some((sql) => pattern.test(sql)) ? [index] : [],
      );
    expect(batches.at(-1)).toHaveLength(4);
    expect(holding(/DELETE FROM monitored_domain/)).toEqual([batches.length - 1]);
    expect(holding(/INSERT INTO dns_authorization_cleanup/)).toEqual([batches.length - 1]);
  });

  it("binds the tenant before cleanup status fields when marking a candidate complete", async () => {
    const run = vi.fn(() => Promise.resolve());
    const statement = {
      bind: vi.fn(() => ({ run })),
    };
    const prepare = vi.fn((sql: string) => {
      void sql;
      return statement;
    });
    const store = createD1DomainCleanupStore({ prepare } as never);
    const candidate = cleanupCandidate({
      recordName: "example.invalid._report._dmarc.reports.example.invalid",
      recordValue: "v=DMARC1;",
      policyDomain: "example.invalid",
      reportingDomain: "reports.example.invalid",
      now: "2026-08-19T00:00:00.000Z",
    });

    await store.complete(candidate, "2026-08-19T00:01:00.000Z");

    expect(prepare.mock.calls[0]?.[0]).toContain("status = ?2");
    expect(statement.bind).toHaveBeenCalledWith(
      "default",
      "completed",
      0,
      candidate.nextAttemptAt,
      null,
      "2026-08-19T00:01:00.000Z",
      "2026-08-19T00:01:00.000Z",
      candidate.recordName,
      candidate.recordValue,
    );
    expect(run).toHaveBeenCalledOnce();
  });
});

describe("cleanup processing", () => {
  it("retains a cross-tenant active reference without deleting it from the provider", async () => {
    const retain = vi.fn(() => Promise.resolve());
    const store = {
      hasCentralReference: vi.fn(() => Promise.resolve(true)),
      retain,
      complete: vi.fn(() => Promise.resolve()),
      retry: vi.fn(() => Promise.resolve()),
    } as unknown as DomainCleanupStore;
    const publisher = {
      publish: vi.fn(),
      remove: vi.fn(() => Promise.resolve({ status: "deleted" as const })),
    };
    const candidate = cleanupCandidate({
      recordName: "example.invalid._report._dmarc.reports.example.invalid",
      recordValue: "v=DMARC1;",
      policyDomain: "example.invalid",
      reportingDomain: "reports.example.invalid",
      now: "2026-08-19T00:00:00.000Z",
    });

    await processCleanupCandidate(store, publisher, candidate, candidate.createdAt);

    expect(publisher.remove).not.toHaveBeenCalled();
    expect(retain.mock.calls).toEqual([[candidate, candidate.createdAt]]);
  });
});

it("checks inactive central domains as shared references before provider deletion", async () => {
  const all = vi.fn(() =>
    Promise.resolve({
      results: [{ domain: "other.invalid", ingest_mode: "central" }],
    }),
  );
  const statement = {
    bind: vi.fn(() => ({ all })),
  };
  const prepare = vi.fn(() => statement);
  const store = createD1DomainCleanupStore({ prepare } as never);

  await expect(store.hasCentralReference("other.invalid", "reports.example.invalid")).resolves.toBe(
    true,
  );
  expect(prepare).toHaveBeenCalledWith(expect.not.stringContaining("is_active = 1"));
});
