import { describe, expect, it, vi } from "vitest";

import type { ParsedTlsRptReport } from "../../../src/ingest/parse/tlsrpt";
import type { ReportDatabase, SqlCommand } from "../../../src/storage/report-writer";
import { writeTlsRptReport } from "../../../src/features/tls/report-writer";

describe("TLS-RPT report writer", () => {
  it("writes the report, policies, and failures in one ordered transaction", async () => {
    const lookups: SqlCommand[] = [];
    const batch = vi.fn((commands: readonly SqlCommand[]) => {
      void commands;
      return Promise.resolve();
    });
    const database: ReportDatabase = {
      first<T>(command: SqlCommand): Promise<T | null> {
        lookups.push(command);
        const row = command.sql.includes("FROM monitored_domain")
          ? { tenant_id: "default", is_active: 1 }
          : null;
        return Promise.resolve(row as T | null);
      },
      batch,
    };

    await expect(
      writeTlsRptReport(database, reportInput(), {
        idGenerator: sequentialIds(100),
      }),
    ).resolves.toEqual({
      status: "stored",
      reportId: 100,
      policyCount: 1,
      failureDetailCount: 1,
    });

    expect(batch).toHaveBeenCalledOnce();
    expect(lookups[1]?.sql).toContain("SELECT tenant_id, id, report_type FROM report");
    expect(lookups[0]?.params).toEqual(["default", "example.invalid"]);
    expect(lookups[1]?.params).toEqual([
      "default",
      "reports@reporter.example.invalid",
      "synthetic-tlsrpt-001",
      1_786_924_800,
      1_787_011_199,
    ]);
    const commands = batch.mock.calls[0]?.[0] ?? [];
    expect(commands).toHaveLength(4);
    expect(commands[0]?.sql).toContain("INSERT INTO report");
    expect(commands[1]?.sql).toContain("INSERT INTO report_warning");
    expect(commands[2]?.sql).toContain("INSERT INTO tlsrpt_policy");
    expect(commands[3]?.sql).toContain("INSERT INTO tlsrpt_failure");
    expect(commands[0]?.params).toEqual([
      100,
      "default",
      "Synthetic Transport Reporter",
      "reports@reporter.example.invalid",
      "synthetic-tlsrpt-001",
      "example.invalid",
      1_786_924_800,
      1_787_011_199,
      "raw/tlsrpt/2026-08-18/synthetic.json",
      "2026-08-18T01:00:00.000Z",
      1,
      256,
      "b".repeat(64),
      "reports@reporter.example.invalid",
    ]);
    expect(commands[1]?.params).toEqual([
      "default",
      100,
      0,
      "synthetic-warning",
      "/policies/0",
      "Synthetic parser warning.",
    ]);
    expect(commands[2]?.params).toEqual([
      101,
      "default",
      100,
      "sts",
      "example.invalid",
      "mx-a.invalid, mx-b.invalid",
      12,
      3,
    ]);
    expect(commands[3]?.params).toEqual([
      "default",
      101,
      "certificate-expired",
      "192.0.2.1",
      "mx-a.invalid",
      null,
      "198.51.100.1",
      3,
      null,
      "CERT_EXPIRED",
    ]);
  });

  it("does not write an unmonitored domain", async () => {
    const batch = vi.fn((commands: readonly SqlCommand[]) => {
      void commands;
      return Promise.resolve();
    });
    const database: ReportDatabase = {
      first: () => Promise.resolve(null),
      batch,
    };

    await expect(writeTlsRptReport(database, reportInput())).resolves.toEqual({
      status: "unmonitored",
      policyDomain: "example.invalid",
    });
    expect(batch).not.toHaveBeenCalled();
  });

  it("rejects a monitored-domain lookup row from another tenant", async () => {
    const batch = vi.fn((commands: readonly SqlCommand[]) => {
      void commands;
      return Promise.resolve();
    });
    const database: ReportDatabase = {
      first<T>(): Promise<T | null> {
        return Promise.resolve({
          tenant_id: "other-tenant",
          is_active: 1,
        } as T);
      },
      batch,
    };

    await expect(writeTlsRptReport(database, reportInput())).rejects.toThrow("tenant boundary");
    expect(batch).not.toHaveBeenCalled();
  });

  it("rejects a dedupe tuple already owned by a different report type", async () => {
    const batch = vi.fn((commands: readonly SqlCommand[]) => {
      void commands;
      return Promise.resolve();
    });
    const database: ReportDatabase = {
      first<T>(command: SqlCommand): Promise<T | null> {
        const row = command.sql.includes("FROM monitored_domain")
          ? { tenant_id: "default", is_active: 1 }
          : {
              tenant_id: "default",
              id: 41,
              report_type: "dmarc-aggregate",
            };
        return Promise.resolve(row as T);
      },
      batch,
    };

    try {
      await writeTlsRptReport(database, reportInput());
      throw new Error("expected cross-type collision rejection");
    } catch (error: unknown) {
      expect(error).toMatchObject({ code: "invalid-payload" });
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw error;
      expect(error.message).toContain("different report type");
    }
    expect(batch).not.toHaveBeenCalled();
  });

  it("rejects a dedupe lookup row from another tenant", async () => {
    const batch = vi.fn((commands: readonly SqlCommand[]) => {
      void commands;
      return Promise.resolve();
    });
    const database: ReportDatabase = {
      first<T>(command: SqlCommand): Promise<T | null> {
        const row = command.sql.includes("FROM monitored_domain")
          ? { tenant_id: "default", is_active: 1 }
          : { tenant_id: "other-tenant", id: 41, report_type: "tlsrpt" };
        return Promise.resolve(row as T);
      },
      batch,
    };

    await expect(writeTlsRptReport(database, reportInput())).rejects.toThrow("tenant boundary");
    expect(batch).not.toHaveBeenCalled();
  });

  it("rejects an excessive policy count before database work", async () => {
    const input = reportInput();
    const firstPolicy = input.report.policies[0];
    if (firstPolicy === undefined) throw new Error("fixture policy is required");
    const database: ReportDatabase = {
      first: () => Promise.reject(new Error("database must not be queried")),
      batch: () => Promise.reject(new Error("database must not be written")),
    };

    await expect(
      writeTlsRptReport(database, {
        ...input,
        report: {
          ...input.report,
          policies: Array.from({ length: 101 }, () => firstPolicy),
        },
      }),
    ).rejects.toMatchObject({ code: "invalid-payload" });
  });

  it.each([
    ["negative raw size", { rawSize: -1 }],
    ["fractional raw size", { rawSize: 1.5 }],
    ["unsafe raw size", { rawSize: Number.MAX_SAFE_INTEGER + 1 }],
    ["non-hex digest", { sha256: "g".repeat(64) }],
    ["uppercase digest", { sha256: "A".repeat(64) }],
    ["short digest", { sha256: "a".repeat(63) }],
  ])("rejects invalid evidence metadata (%s) before database work", async (_name, patch) => {
    const first = vi.fn(() => Promise.reject(new Error("database must not be queried")));
    const batch = vi.fn(() => Promise.reject(new Error("database must not be written")));

    await expect(
      writeTlsRptReport({ first, batch }, { ...reportInput(), ...patch }),
    ).rejects.toMatchObject({ code: "invalid-payload" });
    expect(first).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });

  it("rejects an excessive total failure-detail count before database work", async () => {
    const input = reportInput();
    const firstPolicy = input.report.policies[0];
    const firstFailure = firstPolicy?.failureDetails[0];
    if (firstPolicy === undefined || firstFailure === undefined) {
      throw new Error("fixture policy and failure are required");
    }
    const database: ReportDatabase = {
      first: () => Promise.reject(new Error("database must not be queried")),
      batch: () => Promise.reject(new Error("database must not be written")),
    };

    await expect(
      writeTlsRptReport(database, {
        ...input,
        report: {
          ...input.report,
          policies: [
            {
              ...firstPolicy,
              failureDetails: Array.from({ length: 1_001 }, () => firstFailure),
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "invalid-payload" });
  });

  it("rejects excessive submitted session totals before database work", async () => {
    const input = reportInput();
    const firstPolicy = input.report.policies[0];
    if (firstPolicy === undefined) throw new Error("fixture policy is required");
    const first = vi.fn(() => Promise.reject(new Error("database must not be queried")));
    const batch = vi.fn(() => Promise.reject(new Error("database must not be written")));
    const database: ReportDatabase = { first, batch };
    const excessiveCount = Math.floor(Number.MAX_SAFE_INTEGER / 1_000) + 1;

    await expect(
      writeTlsRptReport(database, {
        ...input,
        report: {
          ...input.report,
          policies: [
            {
              ...firstPolicy,
              summary: {
                ...firstPolicy.summary,
                totalSuccessfulSessionCount: excessiveCount,
              },
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "invalid-payload" });
    expect(first).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });

  it("rejects an excessive failure-detail session count before database work", async () => {
    const input = reportInput();
    const firstPolicy = input.report.policies[0];
    const firstFailure = firstPolicy?.failureDetails[0];
    if (firstPolicy === undefined || firstFailure === undefined) {
      throw new Error("fixture policy and failure are required");
    }
    const first = vi.fn(() => Promise.reject(new Error("database must not be queried")));
    const batch = vi.fn(() => Promise.reject(new Error("database must not be written")));
    const database: ReportDatabase = { first, batch };
    const excessiveCount = Math.floor(Number.MAX_SAFE_INTEGER / 1_000) + 1;

    await expect(
      writeTlsRptReport(database, {
        ...input,
        report: {
          ...input.report,
          policies: [
            {
              ...firstPolicy,
              failureDetails: [
                {
                  ...firstFailure,
                  failedSessionCount: excessiveCount,
                },
              ],
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "invalid-payload" });
    expect(first).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });

  it("rejects a report whose policies cross policy-domain boundaries", async () => {
    const input = reportInput();
    const firstPolicy = input.report.policies[0];
    if (firstPolicy === undefined) throw new Error("fixture policy is required");
    const database: ReportDatabase = {
      first: () => Promise.reject(new Error("database must not be queried")),
      batch: () => Promise.reject(new Error("database must not be written")),
    };

    await expect(
      writeTlsRptReport(database, {
        ...input,
        report: {
          ...input.report,
          policies: [
            ...input.report.policies,
            {
              ...firstPolicy,
              policy: {
                ...firstPolicy.policy,
                policyDomain: "other.invalid",
              },
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "invalid-payload" });
  });

  it("batches 1000-detail TLS-RPT reports within D1 statement and 98-parameter limits", async () => {
    const input = reportInput();
    const firstPolicy = input.report.policies[0];
    const firstFailure = firstPolicy?.failureDetails[0];
    if (firstPolicy === undefined || firstFailure === undefined) {
      throw new Error("fixture policy and failure are required");
    }
    const capturedBatches: (readonly SqlCommand[])[] = [];
    const database: ReportDatabase = {
      first<T>(command: SqlCommand): Promise<T | null> {
        const result = command.sql.includes("FROM monitored_domain")
          ? { tenant_id: "default", is_active: 1 }
          : null;
        return Promise.resolve(result as T | null);
      },
      batch: async (commands) => {
        capturedBatches.push(commands);
      },
    };
    const failures = Array.from({ length: 1_000 }, () => firstFailure);

    const result = await writeTlsRptReport(database, {
      ...input,
      report: {
        ...input.report,
        policies: [{ ...firstPolicy, failureDetails: failures }],
      },
    });

    expect(result).toMatchObject({ status: "stored", failureDetailCount: 1_000 });
    const commands = capturedBatches[0] ?? [];
    expect(commands.length).toBeLessThan(900);
    for (const command of commands) {
      expect(command.params.length).toBeLessThanOrEqual(98);
    }
  });
});

function reportInput() {
  return {
    tenantId: "default",
    r2Key: "raw/tlsrpt/2026-08-18/synthetic.json",
    receivedAt: "2026-08-18T02:00:00+01:00",
    rawSize: 256,
    sha256: "b".repeat(64),
    envelopeFrom: "reports@reporter.example.invalid",
    warnings: [
      {
        code: "synthetic-warning",
        path: "/policies/0",
        message: "Synthetic parser warning.",
      },
    ],
    report: {
      organizationName: "Synthetic Transport Reporter",
      dateRange: {
        startDatetime: "2026-08-17T00:00:00Z",
        endDatetime: "2026-08-17T23:59:59Z",
      },
      contactInfo: "reports@reporter.example.invalid",
      reportId: "synthetic-tlsrpt-001",
      policies: [
        {
          policy: {
            policyType: "sts",
            policyString: ["version: STSv1", "mode: testing"],
            policyDomain: "example.invalid",
            mxHost: ["mx-a.invalid", "mx-b.invalid"],
          },
          summary: {
            totalSuccessfulSessionCount: 12,
            totalFailureSessionCount: 3,
          },
          failureDetails: [
            {
              resultType: "certificate-expired",
              operationalMeaning: "the presented certificate had expired",
              sendingMtaIp: "192.0.2.1",
              receivingMxHostname: "mx-a.invalid",
              receivingMxHelo: null,
              receivingIp: "198.51.100.1",
              failedSessionCount: 3,
              additionalInformation: null,
              failureReasonCode: "CERT_EXPIRED",
            },
          ],
        },
      ],
    } satisfies ParsedTlsRptReport,
  };
}

function sequentialIds(start: number): () => number {
  let next = start;
  return () => next++;
}
