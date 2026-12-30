import { describe, expect, it, vi } from "vitest";

import { createD1DomainCleanupStore } from "../../src/data/domain-cleanup";

describe("domain authorization cleanup store", () => {
  it("removes the domain and durably upserts a pending cleanup candidate in one batch", async () => {
    const batch = vi.fn(() =>
      Promise.resolve([
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
      ]),
    );
    const prepare = vi.fn((sql: string) => {
      const statement = {
        sql,
        bindings: [] as unknown[],
        bind: vi.fn((...values: unknown[]) => {
          statement.bindings = values;
          return statement;
        }),
        all: vi.fn(),
        first: vi.fn(() => Promise.resolve({ domain: "example.invalid" })),
      };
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
    // Snapshot deletion and the cleanup enqueue share the removal transaction.
    const batches = (batch.mock.calls as unknown as [{ sql: string; bindings: unknown[] }[]][]).map(
      ([statements]) => statements,
    );
    const holding = (pattern: RegExp) =>
      batches.flatMap((statements, index) =>
        statements.some((statement) => pattern.test(statement.sql)) ? [index] : [],
      );
    const finalBatch = batches.at(-1) ?? [];
    expect(finalBatch).toHaveLength(8);
    expect(holding(/DELETE FROM monitored_domain/)).toEqual([batches.length - 1]);
    expect(holding(/INSERT INTO dns_authorization_cleanup/)).toEqual([batches.length - 1]);
    expect(holding(/UPDATE alert_rule/)).toEqual([batches.length - 1]);
    expect(holding(/UPDATE export_schedule/)).toEqual([batches.length - 1]);
    expect(holding(/DELETE FROM dkim_selector_provenance/)).toEqual([batches.length - 1]);
    expect(holding(/DELETE FROM domain_change/)).toEqual([batches.length - 1]);
    const enqueueStatement = finalBatch.find((statement) =>
      /INSERT INTO dns_authorization_cleanup/.test(statement.sql),
    );
    expect(enqueueStatement?.bindings[0]).toBe("tenant-a");
  });
});
