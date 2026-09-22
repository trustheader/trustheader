import { describe, expect, it, vi } from "vitest";
import type { AuthorizationPublisher } from "../../src/dns/authorization-publisher";
import {
  createReportAuthorizationDnsService,
  type ReportAuthorizationDnsRepository,
} from "../../src/dns/report-authorization-service";

const REPORTING_DOMAIN = "reports.example.invalid";

function repository(
  overrides: Partial<ReportAuthorizationDnsRepository> = {},
): ReportAuthorizationDnsRepository {
  return {
    findMonitoredDomain: vi.fn(() =>
      Promise.resolve({
        tenantId: "tenant-a",
        policyDomain: "customer.invalid",
        ingestMode: "central" as const,
      }),
    ),
    findCleanupCandidate: vi.fn(() => Promise.resolve(null)),
    dueCleanupCandidates: vi.fn(() => Promise.resolve([])),
    hasCentralReference: vi.fn(() => Promise.resolve(false)),
    completeCleanup: vi.fn(() => Promise.resolve()),
    retainCleanup: vi.fn(() => Promise.resolve()),
    retryCleanup: vi.fn(() => Promise.resolve()),
    ...overrides,
  };
}

function publisher(): AuthorizationPublisher & {
  publish: ReturnType<typeof vi.fn<AuthorizationPublisher["publish"]>>;
  remove: ReturnType<typeof vi.fn<AuthorizationPublisher["remove"]>>;
} {
  return {
    publish: vi.fn<AuthorizationPublisher["publish"]>(() => Promise.resolve({ status: "created" })),
    remove: vi.fn<AuthorizationPublisher["remove"]>(() => Promise.resolve({ status: "deleted" })),
  };
}

function cleanupCandidate(policyDomain: string) {
  return {
    tenantId: "tenant-a",
    policyDomain,
    recordName: `${policyDomain}._report._dmarc.${REPORTING_DOMAIN}`,
    recordValue: "v=DMARC1;",
    attemptCount: 0,
    nextAttemptAt: "2026-08-22T00:00:00.000Z",
  };
}

describe("least-privilege report-authorization DNS service", () => {
  it("publishes only the derived authorization record for a monitored domain in its fixed tenant", async () => {
    const dns = publisher();
    const service = createReportAuthorizationDnsService({
      tenantId: "tenant-a",
      reportingDomain: REPORTING_DOMAIN,
      repository: repository(),
      publisher: dns,
    });

    await expect(service.reconcile("customer.invalid")).resolves.toEqual({
      status: "published",
    });
    expect(dns.publish).toHaveBeenCalledWith(
      `customer.invalid._report._dmarc.${REPORTING_DOMAIN}`,
      "v=DMARC1;",
    );
  });

  it("denies a row outside the binding's fixed tenant without touching DNS", async () => {
    const dns = publisher();
    const service = createReportAuthorizationDnsService({
      tenantId: "tenant-a",
      reportingDomain: REPORTING_DOMAIN,
      repository: repository({
        findMonitoredDomain: vi.fn(() =>
          Promise.resolve({
            tenantId: "tenant-b",
            policyDomain: "customer.invalid",
            ingestMode: "central" as const,
          }),
        ),
      }),
      publisher: dns,
    });

    await expect(service.reconcile("customer.invalid")).resolves.toEqual({ status: "denied" });
    expect(dns.publish).not.toHaveBeenCalled();
    expect(dns.remove).not.toHaveBeenCalled();
  });

  it("fails closed as unavailable when tenant-scoped storage cannot authorize the operation", async () => {
    const dns = publisher();
    const service = createReportAuthorizationDnsService({
      tenantId: "tenant-a",
      reportingDomain: REPORTING_DOMAIN,
      repository: repository({
        findMonitoredDomain: vi.fn(() => Promise.reject(new Error("synthetic D1 failure"))),
      }),
      publisher: dns,
    });

    await expect(service.reconcile("customer.invalid")).resolves.toEqual({
      status: "unavailable",
    });
    expect(dns.publish).not.toHaveBeenCalled();
    expect(dns.remove).not.toHaveBeenCalled();
  });

  it("withdraws only the derived record after an authorised switch to per-zone ingest", async () => {
    const dns = publisher();
    const service = createReportAuthorizationDnsService({
      tenantId: "tenant-a",
      reportingDomain: REPORTING_DOMAIN,
      repository: repository({
        findMonitoredDomain: vi.fn(() =>
          Promise.resolve({
            tenantId: "tenant-a",
            policyDomain: "customer.invalid",
            ingestMode: "per-zone" as const,
          }),
        ),
      }),
      publisher: dns,
    });

    await expect(service.reconcile("customer.invalid")).resolves.toEqual({
      status: "withdrawn",
    });
    expect(dns.remove).toHaveBeenCalledWith(
      `customer.invalid._report._dmarc.${REPORTING_DOMAIN}`,
      "v=DMARC1;",
    );
  });

  it("processes only a fixed-tenant durable cleanup candidate after domain removal", async () => {
    const candidate = cleanupCandidate("customer.invalid");
    const completeCleanup = vi.fn(() => Promise.resolve());
    const dns = publisher();
    const service = createReportAuthorizationDnsService({
      tenantId: "tenant-a",
      reportingDomain: REPORTING_DOMAIN,
      repository: repository({
        findMonitoredDomain: vi.fn(() => Promise.resolve(null)),
        findCleanupCandidate: vi.fn(() => Promise.resolve(candidate)),
        completeCleanup,
      }),
      publisher: dns,
    });

    await expect(service.reconcile("customer.invalid")).resolves.toEqual({
      status: "withdrawn",
    });
    expect(dns.remove).toHaveBeenCalledWith(candidate.recordName, candidate.recordValue);
    expect(completeCleanup).toHaveBeenCalledWith(candidate);
  });

  it("continues scheduled cleanup after one provider failure and reports availability", async () => {
    const first = cleanupCandidate("first.invalid");
    const second = cleanupCandidate("second.invalid");
    const retryCleanup = vi.fn(() => Promise.resolve());
    const completeCleanup = vi.fn(() => Promise.resolve());
    const dns = publisher();
    dns.remove
      .mockResolvedValueOnce({ status: "failed", detail: "synthetic provider failure" })
      .mockResolvedValueOnce({ status: "deleted" });
    const service = createReportAuthorizationDnsService({
      tenantId: "tenant-a",
      reportingDomain: REPORTING_DOMAIN,
      repository: repository({
        dueCleanupCandidates: vi.fn(() => Promise.resolve([first, second])),
        retryCleanup,
        completeCleanup,
      }),
      publisher: dns,
    });

    await expect(service.processDue()).resolves.toEqual({ processed: 2, unavailable: 1 });
    expect(retryCleanup).toHaveBeenCalledWith(first);
    expect(completeCleanup).toHaveBeenCalledWith(second);
  });
});
