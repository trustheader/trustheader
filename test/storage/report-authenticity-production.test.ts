import { describe, expect, it, vi } from "vitest";

import type { ParsedAggregateReport } from "../../src/ingest/parse";
import {
  type ReportDatabase,
  type SqlCommand,
  writeAggregateReport,
} from "../../src/storage/report-writer";

describe("production report authenticity persistence", () => {
  it("stores a trusted failure, ordered reasons, and default exclusion atomically", async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const database = authenticityDatabase(historyRows(5), batch);

    const result = await writeAggregateReport(
      database,
      aggregateInput({
        authenticationEvidence: {
          provenance: {
            source: "arc-sealed-receipt",
            sourceEventId: "activity-current",
            observedAt: "2026-08-20T00:00:30.000Z",
          },
          senderAuthentication: "fail",
          spfAligned: false,
          dkimAligned: false,
          reasonCode: "arc-sealed-verdict",
        },
      }),
      { idGenerator: sequentialIds(1800) },
    );

    expect(result).toMatchObject({
      status: "stored",
      reportId: 1800,
      rollups: [],
      effectiveDisposition: "exclude",
      includedInAnalytics: false,
    });
    const commands = batch.mock.calls[0]?.[0] ?? [];
    const reportInsert = requiredCommand(commands, "INSERT INTO report");
    const reasons = commands.filter((command) =>
      command.sql.includes("INSERT INTO report_authenticity_reason"),
    );
    expect(reportInsert.params).toEqual(
      expect.arrayContaining([
        "arc-sealed-receipt",
        "2026-08-20T00:00:30.000Z",
        "activity-current",
        "exclude",
      ]),
    );
    expect(reasons).toHaveLength(1);
    const values = reasons[0]?.params ?? [];
    expect(values).toHaveLength(5 * 6);
    const rows = Array.from({ length: 5 }, (_, index) => values.slice(index * 6, (index + 1) * 6));
    expect(rows.map((row) => row[3])).toEqual([
      "sender-authentication-failed",
      "reporter-domain-matched",
      "reporter-identity-consistent",
      "report-period-plausible",
      "report-volume-plausible",
    ]);
    expect(rows.map((row) => row[2])).toEqual([0, 1, 2, 3, 4]);
  });

  it("persists an assessed unknown after provenance exhaustion with all provenance fields null", async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const database = authenticityDatabase([], batch);

    const result = await writeAggregateReport(
      database,
      aggregateInput({
        authenticationEvidence: {
          provenance: null,
          senderAuthentication: "unknown",
          spfAligned: null,
          dkimAligned: null,
          reasonCode: "email-routing-receipt-unavailable",
        },
      }),
      { idGenerator: sequentialIds(1900) },
    );

    expect(result.status).toBe("stored");
    const commands = batch.mock.calls[0]?.[0] ?? [];
    const reportInsert = requiredCommand(commands, "INSERT INTO report");
    expect(reportInsert.params.slice(-7)).toEqual([null, null, null, 50, 1, 1, "exclude"]);
    const firstReason = requiredCommand(commands, "INSERT INTO report_authenticity_reason");
    expect(firstReason.params[3]).toBe("email-routing-receipt-unavailable");
  });

  it("includes a uniquely matched platform receipt with an explicit authentication pass", async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const database = authenticityDatabase([], batch);

    const result = await writeAggregateReport(
      database,
      aggregateInput({
        authenticationEvidence: {
          provenance: {
            source: "arc-sealed-receipt",
            sourceEventId: "activity-current",
            observedAt: "2026-08-20T00:00:30.000Z",
          },
          senderAuthentication: "pass",
          spfAligned: true,
          dkimAligned: null,
          reasonCode: "arc-sealed-verdict",
        },
      }),
      { idGenerator: sequentialIds(1925) },
    );

    expect(result).toMatchObject({
      status: "stored",
      reportId: 1925,
      effectiveDisposition: "include",
      includedInAnalytics: true,
    });
    if (result.status !== "stored") throw new Error("Expected a stored report.");
    expect(result.rollups).toHaveLength(1);
    const commands = batch.mock.calls[0]?.[0] ?? [];
    const reportInsert = requiredCommand(commands, "INSERT INTO report");
    expect(reportInsert.params.slice(-7, -4)).toEqual([
      "arc-sealed-receipt",
      "2026-08-20T00:00:30.000Z",
      "activity-current",
    ]);
    expect(reportInsert.params.slice(-2)).toEqual([0, "include"]);
  });

  it("stores a repeat aggregate after receipt-level Email Routing provenance", async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const priorReceipt = {
      ...historyRows(1)[0],
      authenticity_source_event_id: null,
    };
    const database = authenticityDatabase([priorReceipt], batch);

    const result = await writeAggregateReport(database, aggregateInput(), {
      idGenerator: sequentialIds(1950),
    });

    expect(result).toMatchObject({ status: "stored", reportId: 1950 });
  });

  it("reads at most the frozen 30-report and 90-day baseline before the insert", async () => {
    const batch = vi.fn<(commands: readonly SqlCommand[]) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const allCommands: SqlCommand[] = [];
    const all = <T>(command: SqlCommand): Promise<readonly T[]> => {
      expect(batch).not.toHaveBeenCalled();
      allCommands.push(command);
      return Promise.resolve(historyRows(30) as readonly T[]);
    };
    const database = authenticityDatabase([], batch, all);

    await writeAggregateReport(database, aggregateInput(), {
      idGenerator: sequentialIds(2000),
    });

    expect(allCommands).toHaveLength(1);
    const command = allCommands[0];
    expect(command?.sql).toContain("LIMIT 30");
    expect(command?.sql).toContain("authenticity_effective_disposition = 'include'");
    expect(command?.params).toEqual(
      expect.arrayContaining([
        "default",
        "receiver.example.invalid",
        "example.invalid",
        "2026-05-22T00:00:00.000Z",
        "2026-08-20T00:00:00.000Z",
      ]),
    );
    expect(command).toBeDefined();
  });
});

function authenticityDatabase(
  rows: readonly Record<string, unknown>[],
  batch: (commands: readonly SqlCommand[]) => Promise<void>,
  all: <T>(command: SqlCommand) => Promise<readonly T[]> = <T>() =>
    Promise.resolve(rows as readonly T[]),
): ReportDatabase {
  return {
    first<T>(command: SqlCommand): Promise<T | null> {
      const row = command.sql.includes("FROM monitored_domain") ? { is_active: 1 } : null;
      return Promise.resolve(row as T | null);
    },
    all,
    batch,
  };
}

function historyRows(count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => ({
    report_type: "dmarc-aggregate",
    reporter_email: "reports@receiver.example.invalid",
    external_report_id: `prior-${String(index)}`,
    policy_domain: "example.invalid",
    authenticity_envelope_from: "bounce@receiver.example.invalid",
    period_start: 1_776_556_800 - (index + 1) * 86_400,
    period_end: 1_776_643_200 - (index + 1) * 86_400,
    received_at: new Date(
      Date.parse("2026-08-20T00:00:00.000Z") - (index + 1) * 86_400_000,
    ).toISOString(),
    volume: 100,
    authenticity_provenance_source: "arc-sealed-receipt",
    authenticity_provenance_observed_at: "2026-08-19T00:00:30.000Z",
    authenticity_source_event_id: `activity-${String(index)}`,
    authenticity_effective_disposition: "include",
  }));
}

function aggregateInput(
  overrides: Record<string, unknown> = {},
): Parameters<typeof writeAggregateReport>[1] {
  return {
    tenantId: "default",
    r2Key: "raw/dmarc-aggregate/2026-08-20/synthetic.xml",
    receivedAt: "2026-08-20T00:00:00.000Z",
    schemaGeneration: "rfc9990",
    rawSize: 512,
    sha256: "a".repeat(64),
    envelopeFrom: "bounce@receiver.example.invalid",
    warnings: [],
    report: parsedReport(),
    ...overrides,
  };
}

function parsedReport(): ParsedAggregateReport {
  return {
    version: "1.0",
    reportMetadata: {
      orgName: "Synthetic Reporter",
      email: "reports@receiver.example.invalid",
      extraContactInfo: null,
      reportId: "current-report",
      dateRange: { begin: 1_776_556_800, end: 1_776_643_200 },
      errors: [],
      generator: null,
    },
    policyPublished: {
      domain: "example.invalid",
      discoveryMethod: "treewalk",
      p: "reject",
      sp: null,
      np: null,
      psd: null,
      fo: null,
      adkim: null,
      aspf: null,
      testing: null,
      pct: null,
    },
    records: [
      {
        row: {
          sourceIp: "192.0.2.1",
          count: 100,
          policyEvaluated: {
            disposition: "reject",
            dkim: "pass",
            spf: "fail",
            reasons: [],
          },
        },
        identifiers: {
          headerFrom: "example.invalid",
          envelopeFrom: null,
          envelopeTo: null,
        },
        authResults: { dkim: [], spf: [] },
      },
    ],
  };
}

function requiredCommand(commands: readonly SqlCommand[], fragment: string): SqlCommand {
  const command = commands.find((candidate) => candidate.sql.includes(fragment));
  if (command === undefined) throw new Error(`Missing command: ${fragment}`);
  return command;
}

function sequentialIds(start: number): () => number {
  let next = start;
  return () => next++;
}
