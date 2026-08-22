import { describe, expect, it, vi } from "vitest";

import { createD1ReportAuthorizationDnsRepository } from "../../src/dns/report-authorization-repository";

describe("report-authorization DNS repository", () => {
  it("binds the fixed tenant before the policy domain", async () => {
    const first = vi.fn(() =>
      Promise.resolve({
        tenant_id: "tenant-a",
        domain: "customer.invalid",
        ingest_mode: "central",
      }),
    );
    const bind = vi.fn(() => ({ first }));
    const repository = createD1ReportAuthorizationDnsRepository({
      prepare: vi.fn(() => ({ bind })),
    } as never);

    await expect(repository.findMonitoredDomain("tenant-a", "customer.invalid")).resolves.toEqual({
      tenantId: "tenant-a",
      policyDomain: "customer.invalid",
      ingestMode: "central",
    });
    expect(bind).toHaveBeenCalledWith("tenant-a", "customer.invalid");
  });

  it("uses the injected clock for cleanup completion timestamps", async () => {
    const run = vi.fn(() => Promise.resolve({}));
    const bind = vi.fn(() => ({ run }));
    const repository = createD1ReportAuthorizationDnsRepository(
      { prepare: vi.fn(() => ({ bind })) } as never,
      () => new Date("2026-08-22T08:00:00.000Z"),
    );

    await repository.completeCleanup({
      tenantId: "tenant-a",
      policyDomain: "customer.invalid",
      recordName: "customer.invalid._report._dmarc.reports.example.invalid",
      recordValue: "v=DMARC1",
      attemptCount: 2,
      nextAttemptAt: "2026-08-22T07:00:00.000Z",
    });

    expect(bind).toHaveBeenCalledWith(
      "tenant-a",
      "completed",
      2,
      "2026-08-22T07:00:00.000Z",
      null,
      "2026-08-22T08:00:00.000Z",
      "2026-08-22T08:00:00.000Z",
      "customer.invalid._report._dmarc.reports.example.invalid",
      "v=DMARC1",
    );
  });
});
