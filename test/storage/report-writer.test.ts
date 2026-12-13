import { expect, it, vi } from "vitest";
import { RECEIPT_INGEST_BUDGET_LIMITS, ReceiptIngestBudget } from "../../src/ingest/budget";
import type { ParsedAggregateReport } from "../../src/ingest/parse";
import {
  type ReportDatabase,
  type SqlCommand,
  writeAggregateReport,
  writeFailureReport,
} from "../../src/storage/report-writer";

it("stores a minimized failure report and warnings in one batch without local-parts or content", async () => {
  const batch = vi.fn((commands: readonly SqlCommand[]) => {
    void commands;
    return Promise.resolve();
  });
  const db: ReportDatabase = {
    first<T>(command: SqlCommand): Promise<T | null> {
      const result = command.sql.includes("FROM monitored_domain") ? { is_active: 1 } : null;
      return Promise.resolve(result as T | null);
    },
    batch,
  };

  const result = await writeFailureReport(
    db,
    {
      tenantId: "default",
      r2Key: "raw/dmarc-failure/2026-08-18/synthetic.eml",
      receivedAt: "2026-08-18T01:00:00.000Z",
      rawSize: 900,
      sha256: "b".repeat(64),
      envelopeFrom: "private-reporter@receiver.example.invalid",
      warnings: [
        {
          code: "pre-rfc9991-field",
          path: "message/feedback-report/identity-alignment",
          message: "private warning payload must not be persisted",
        },
      ],
      report: {
        feedbackType: "auth-failure",
        authFailure: ["dmarc"],
        identityAlignment: null,
        deliveryResult: "reject",
        reportedDomain: "example.invalid",
        sourceIp: "192.0.2.8",
        arrivalDate: "Thu, 18 Aug 2026 01:00:00 +0000",
        originalEnvelopeId: "synthetic-envelope-id",
        originalMailFromDomain: "sender.example.invalid",
        originalRcptToDomain: "recipient.example.invalid",
        dkimDomain: "signing.example.invalid",
        dkimSelector: "selector",
        dkimIdentityDomain: "identity.example.invalid",
        spfDns: 'txt: example.invalid: "v=spf1 -all"',
        schemaGeneration: "rfc9991",
      },
    },
    { idGenerator: () => 300 },
  );

  expect(result).toEqual({ status: "stored", reportId: 300 });
  expect(batch).toHaveBeenCalledOnce();
  const commands = batch.mock.calls[0]?.[0] ?? [];
  expect(commands.map(({ sql }) => sql)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("INSERT INTO report"),
      expect.stringContaining("INSERT INTO dmarc_failure_report"),
      expect.stringContaining("INSERT INTO report_warning"),
    ]),
  );
  const persisted = JSON.stringify(commands.map(({ params }) => params));
  expect(persisted).not.toContain("private-reporter");
  expect(persisted).not.toContain("private warning payload");
  expect(persisted).toContain("receiver.example.invalid");
  expect(persisted).toContain("sender.example.invalid");
  expect(persisted).toContain("recipient.example.invalid");
});

it.each(["d1LogicalRows", "d1Statements"] as const)(
  "rejects failure-report %s N+1 before allocating or submitting the D1 batch",
  async (dimension) => {
    const batch = vi.fn(() => Promise.resolve());
    const database: ReportDatabase = {
      first<T>(command: SqlCommand): Promise<T | null> {
        const row = command.sql.includes("FROM monitored_domain") ? { is_active: 1 } : null;
        return Promise.resolve(row as T | null);
      },
      batch,
    };
    const atLimit = new ReceiptIngestBudget();
    atLimit.charge(dimension, RECEIPT_INGEST_BUDGET_LIMITS[dimension] - 2);
    await expect(
      writeFailureReport(database, failureInput(), { ingestBudget: atLimit }),
    ).resolves.toMatchObject({
      status: "stored",
    });
    expect(atLimit.used(dimension)).toBe(RECEIPT_INGEST_BUDGET_LIMITS[dimension]);
    expect(batch).toHaveBeenCalledOnce();
    batch.mockClear();

    const ingestBudget = new ReceiptIngestBudget();
    ingestBudget.charge(dimension, RECEIPT_INGEST_BUDGET_LIMITS[dimension] - 1);

    await expect(
      writeFailureReport(database, failureInput(), { ingestBudget }),
    ).rejects.toMatchObject({
      code: "cardinality-budget-exceeded",
      dimension,
      maximum: RECEIPT_INGEST_BUDGET_LIMITS[dimension],
      attempted: RECEIPT_INGEST_BUDGET_LIMITS[dimension] + 1,
    });
    expect(batch).not.toHaveBeenCalled();
  },
);

it("does not treat an aggregate identity as a duplicate failure report", async () => {
  const batch = vi.fn(() => Promise.resolve());
  const db: ReportDatabase = {
    first<T>(command: SqlCommand): Promise<T | null> {
      const result = command.sql.includes("FROM monitored_domain")
        ? { is_active: 1 }
        : command.sql.includes("report_type = 'dmarc-failure'")
          ? null
          : { id: 41 };
      return Promise.resolve(result as T | null);
    },
    batch,
  };

  await expect(writeFailureReport(db, failureInput(), { idGenerator: () => 301 })).resolves.toEqual(
    { status: "stored", reportId: 301 },
  );
  expect(batch).toHaveBeenCalledOnce();
});

it.each([
  ["policy domain", { reportedDomain: "bad_domain.invalid" }],
  ["mail-from domain", { originalMailFromDomain: "-bad.example.invalid" }],
  ["recipient domain", { originalRcptToDomain: "bad-.example.invalid" }],
  ["DKIM domain", { dkimDomain: `${"a".repeat(64)}.example.invalid` }],
  ["DKIM identity domain", { dkimIdentityDomain: "bad..example.invalid" }],
])("rejects an invalid DNS label in the failure %s before D1 work", async (_name, patch) => {
  const first = vi.fn(() => Promise.reject(new Error("D1 must not be queried")));
  const batch = vi.fn(() => Promise.reject(new Error("D1 must not be written")));
  const input = failureInput();

  await expect(
    writeFailureReport({ first, batch }, { ...input, report: { ...input.report, ...patch } }),
  ).rejects.toMatchObject({ code: "invalid-payload" });
  expect(first).not.toHaveBeenCalled();
  expect(batch).not.toHaveBeenCalled();
});

it("submits the report and every child row in one transactional batch", async () => {
  const batch = vi.fn((commands: readonly SqlCommand[]) => {
    void commands;
    return Promise.resolve();
  });
  const db: ReportDatabase = {
    first<T>(command: SqlCommand): Promise<T | null> {
      const result = command.sql.includes("FROM monitored_domain") ? { is_active: 1 } : null;
      return Promise.resolve(result as T | null);
    },
    batch,
  };

  const result = await writeAggregateReport(db, aggregateInput(), {
    idGenerator: sequentialIds(100),
  });

  expect(result).toMatchObject({
    status: "stored",
    reportId: 100,
    detailRowCount: 1,
  });
  expect(batch).toHaveBeenCalledOnce();
  const batched = batch.mock.calls[0]?.[0] ?? [];
  expect(batched).toHaveLength(7);
  expect(batched.map((statement) => statement.sql)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("INSERT INTO report"),
      expect.stringContaining("INSERT INTO report_warning"),
      expect.stringContaining("INSERT INTO report_authenticity_reason"),
      expect.stringContaining("INSERT INTO dmarc_row"),
      expect.stringContaining("INSERT INTO dmarc_auth_dkim"),
      expect.stringContaining("INSERT INTO dmarc_auth_spf"),
      expect.stringContaining("INSERT INTO dmarc_override"),
    ]),
  );
  expect(batched[0]?.params).toContain("treewalk");
});

it("does not treat a failure identity as a duplicate aggregate report", async () => {
  const batch = vi.fn(() => Promise.resolve());
  const db: ReportDatabase = {
    first<T>(command: SqlCommand): Promise<T | null> {
      const result = command.sql.includes("FROM monitored_domain")
        ? { is_active: 1 }
        : command.sql.includes("report_type = 'dmarc-aggregate'")
          ? null
          : { id: 42 };
      return Promise.resolve(result as T | null);
    },
    batch,
  };

  await expect(
    writeAggregateReport(db, aggregateInput(), {
      idGenerator: sequentialIds(201),
    }),
  ).resolves.toMatchObject({ status: "stored", reportId: 201 });
  expect(batch).toHaveBeenCalledOnce();
});

it("normalises an omitted RFC 9990 SPF scope to the only valid mfrom value", async () => {
  const batch = vi.fn((commands: readonly SqlCommand[]) => {
    void commands;
    return Promise.resolve();
  });
  const db: ReportDatabase = {
    first<T>(command: SqlCommand): Promise<T | null> {
      const result = command.sql.includes("FROM monitored_domain") ? { is_active: 1 } : null;
      return Promise.resolve(result as T | null);
    },
    batch,
  };
  const input = aggregateInput();
  const record = input.report.records[0];
  if (record === undefined) throw new Error("synthetic record is missing");

  await writeAggregateReport(
    db,
    {
      ...input,
      report: {
        ...input.report,
        records: [
          {
            ...record,
            authResults: {
              ...record.authResults,
              spf: record.authResults.spf.map((result) => ({
                ...result,
                scope: null,
              })),
            },
          },
        ],
      },
    },
    { idGenerator: sequentialIds(150) },
  );

  const spfInsert = (batch.mock.calls[0]?.[0] ?? []).find((command) =>
    command.sql.includes("INSERT INTO dmarc_auth_spf"),
  );
  expect(spfInsert?.params[3]).toBe("mfrom");
});

it("returns an explicit outcome when the policy domain is not monitored", async () => {
  const batch = vi.fn((commands: readonly SqlCommand[]) => {
    void commands;
    return Promise.resolve();
  });
  const db: ReportDatabase = {
    first<T>(): Promise<T | null> {
      return Promise.resolve(null);
    },
    batch,
  };

  await expect(writeAggregateReport(db, aggregateInput())).resolves.toEqual({
    status: "unmonitored",
    policyDomain: "example.invalid",
  });
  expect(batch).not.toHaveBeenCalled();
});

it("does not attribute a new report to an inactive monitored domain", async () => {
  const batch = vi.fn(() => Promise.resolve());
  const db: ReportDatabase = {
    first<T>(): Promise<T | null> {
      return Promise.resolve({ is_active: 0 } as T);
    },
    batch,
  };

  await expect(writeAggregateReport(db, aggregateInput())).resolves.toEqual({
    status: "unmonitored",
    policyDomain: "example.invalid",
  });
  expect(batch).not.toHaveBeenCalled();
});

it("returns the existing report without writing child rows on replay", async () => {
  const batch = vi.fn((commands: readonly SqlCommand[]) => {
    void commands;
    return Promise.resolve();
  });
  const db: ReportDatabase = {
    first<T>(command: SqlCommand): Promise<T | null> {
      let result: Record<string, unknown> | null = null;
      if (command.sql.includes("FROM monitored_domain")) {
        result = { is_active: 1 };
      } else if (command.sql.includes("FROM report")) {
        result = { id: 55 };
      }
      return Promise.resolve(result as T | null);
    },
    batch,
  };

  await expect(writeAggregateReport(db, aggregateInput())).resolves.toEqual({
    status: "duplicate",
    reportId: 55,
    detailRowCount: 1,
  });
  expect(batch).not.toHaveBeenCalled();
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
    writeAggregateReport({ first, batch }, { ...aggregateInput(), ...patch }),
  ).rejects.toMatchObject({ code: "invalid-payload" });
  expect(first).not.toHaveBeenCalled();
  expect(batch).not.toHaveBeenCalled();
});

it.each([null, "", "   "])(
  "rejects activity provenance with a missing source event id (%j) at the write boundary",
  async (sourceEventId) => {
    const batch = vi.fn(() => Promise.resolve());
    const db: ReportDatabase = {
      first<T>(command: SqlCommand): Promise<T | null> {
        const result = command.sql.includes("FROM monitored_domain") ? { is_active: 1 } : null;
        return Promise.resolve(result as T | null);
      },
      batch,
    };

    await expect(
      writeAggregateReport(db, {
        ...aggregateInput(),
        authenticationEvidence: {
          provenance: {
            source: "arc-sealed-receipt",
            sourceEventId,
            observedAt: "2026-08-18T01:00:00.000Z",
          },
          senderAuthentication: "pass",
          spfAligned: true,
          dkimAligned: true,
          reasonCode: "arc-sealed-verdict",
        },
      }),
    ).rejects.toMatchObject({
      code: "invalid-payload",
      message: "Aggregate report activity provenance requires a non-empty source event id",
    });
    expect(batch).not.toHaveBeenCalled();
  },
);

it("treats a concurrent UNIQUE-conflict winner as a duplicate", async () => {
  let reportLookups = 0;
  const batch = vi.fn(() => Promise.reject(new Error("UNIQUE constraint failed")));
  const db: ReportDatabase = {
    first<T>(command: SqlCommand): Promise<T | null> {
      let result: Record<string, unknown> | null = null;
      if (command.sql.includes("FROM monitored_domain")) {
        result = { is_active: 1 };
      } else if (command.sql.includes("FROM report")) {
        reportLookups += 1;
        result = reportLookups === 1 ? null : { id: 89 };
      }
      return Promise.resolve(result as T | null);
    },
    batch,
  };

  await expect(writeAggregateReport(db, aggregateInput())).resolves.toEqual({
    status: "duplicate",
    reportId: 89,
    detailRowCount: 1,
  });
  expect(batch).toHaveBeenCalledOnce();
});

it("returns one rollup whose count reconciles with each stored detail row", async () => {
  const batches: (readonly SqlCommand[])[] = [];
  const db: ReportDatabase = {
    first<T>(command: SqlCommand): Promise<T | null> {
      const result = command.sql.includes("FROM monitored_domain") ? { is_active: 1 } : null;
      return Promise.resolve(result as T | null);
    },
    batch(commands: readonly SqlCommand[]): Promise<void> {
      batches.push(commands);
      return Promise.resolve();
    },
  };

  const result = await writeAggregateReport(
    db,
    {
      ...aggregateInput(),
      authenticationEvidence: {
        provenance: {
          source: "arc-sealed-receipt",
          sourceEventId: "activity-synthetic-report-1",
          observedAt: "2026-08-18T01:00:00.000Z",
        },
        senderAuthentication: "pass",
        spfAligned: true,
        dkimAligned: true,
        reasonCode: "arc-sealed-verdict",
      },
    },
    {
      idGenerator: sequentialIds(200),
    },
  );
  if (result.status !== "stored") throw new Error("report was not stored");

  const storedCounts = (batches[0] ?? [])
    .filter((command) => command.sql.includes("INSERT INTO dmarc_row"))
    .map((command) => command.params[4]);
  expect(result.rollups.map((point) => point.messageCount)).toEqual(storedCounts);
  expect(result.rollups[0]).toMatchObject({
    tenantId: "default",
    policyDomain: "example.invalid",
    sourceIp: "192.0.2.1",
    reporterOrg: "Synthetic Reporter",
    providerKey: "",
  });
});

function sequentialIds(start: number): () => number {
  let next = start;
  return () => next++;
}

function failureInput() {
  return {
    tenantId: "default",
    r2Key: "raw/dmarc-failure/2026-08-18/synthetic.eml",
    receivedAt: "2026-08-18T01:00:00.000Z",
    rawSize: 900,
    sha256: "b".repeat(64),
    envelopeFrom: "reporter@receiver.example.invalid",
    warnings: [],
    report: {
      feedbackType: "auth-failure",
      authFailure: ["dmarc"],
      identityAlignment: null,
      deliveryResult: "reject",
      reportedDomain: "example.invalid",
      sourceIp: "192.0.2.8",
      arrivalDate: "Thu, 18 Aug 2026 01:00:00 +0000",
      originalEnvelopeId: "synthetic-envelope-id",
      originalMailFromDomain: "sender.example.invalid",
      originalRcptToDomain: "recipient.example.invalid",
      dkimDomain: "signing.example.invalid",
      dkimSelector: "selector",
      dkimIdentityDomain: "identity.example.invalid",
      spfDns: null,
      schemaGeneration: "rfc9991",
    },
  };
}

function aggregateInput() {
  return {
    tenantId: "default",
    r2Key: "raw/dmarc-aggregate/2026-08-18/synthetic.eml",
    receivedAt: "2026-08-18T01:00:00.000Z",
    schemaGeneration: "rfc9990" as const,
    rawSize: 512,
    sha256: "a".repeat(64),
    envelopeFrom: "reports@reporter.example.invalid",
    warnings: [
      {
        code: "synthetic-warning",
        path: "/feedback/report_metadata",
        message: "Synthetic parser warning.",
      },
    ],
    report: {
      version: "1.0",
      reportMetadata: {
        orgName: "Synthetic Reporter",
        email: "reports@reporter.example.invalid",
        extraContactInfo: null,
        reportId: "synthetic-report-1",
        dateRange: { begin: 1_786_924_800, end: 1_787_011_200 },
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
            count: 12,
            policyEvaluated: {
              disposition: "reject",
              dkim: "pass",
              spf: "fail",
              reasons: [{ type: "local-policy", comment: "synthetic" }],
            },
          },
          identifiers: {
            headerFrom: "example.invalid",
            envelopeFrom: null,
            envelopeTo: null,
          },
          authResults: {
            dkim: [
              {
                domain: "example.invalid",
                selector: "synthetic",
                result: "pass",
                humanResult: null,
              },
            ],
            spf: [
              {
                domain: "example.invalid",
                scope: "mfrom",
                result: "pass",
                humanResult: null,
              },
            ],
          },
        },
      ],
    } satisfies ParsedAggregateReport,
  };
}

it("batches 300+ record DMARC reports within D1 statement and 98-parameter limits", async () => {
  const capturedBatches: (readonly SqlCommand[])[] = [];
  const db: ReportDatabase = {
    first<T>(command: SqlCommand): Promise<T | null> {
      const result = command.sql.includes("FROM monitored_domain") ? { is_active: 1 } : null;
      return Promise.resolve(result as T | null);
    },
    batch: async (commands) => {
      capturedBatches.push(commands);
    },
  };
  const base = aggregateInput();
  const baseRecord = base.report.records[0];
  if (baseRecord === undefined) throw new Error("base record missing");
  const records = Array.from({ length: 300 }, (_, index) => ({
    ...baseRecord,
    row: { ...baseRecord.row, sourceIp: `192.0.2.${String(index % 255)}` },
  }));
  const warnings = Array.from({ length: 256 }, (_, index) => ({
    code: "missing-selector",
    message: "DKIM authentication results have no selector.",
    path: `feedback/record/${String(index)}`,
  }));

  const result = await writeAggregateReport(
    db,
    {
      ...base,
      warnings,
      report: { ...base.report, records },
    },
    { idGenerator: sequentialIds(500) },
  );

  expect(result).toMatchObject({ status: "stored", detailRowCount: 300 });
  const commands = capturedBatches[0] ?? [];
  expect(commands.length).toBeLessThan(900);
  for (const command of commands) {
    expect(command.params.length).toBeLessThanOrEqual(98);
  }
});

it.each([
  ["negative periodStart", { begin: -1, end: 100 }],
  ["inverted period", { begin: 200, end: 100 }],
] as const)("rejects %s with MalformedInput", async (_label, range) => {
  const base = aggregateInput();
  const db: ReportDatabase = {
    first: () => Promise.reject(new Error("database must not be queried")),
    batch: () => Promise.reject(new Error("database must not be written")),
  };
  await expect(
    writeAggregateReport(db, {
      ...base,
      report: {
        ...base.report,
        reportMetadata: { ...base.report.reportMetadata, dateRange: range },
      },
    }),
  ).rejects.toMatchObject({ kind: "malformed-input", code: "invalid-payload" });
});

it("rejects negative record count with MalformedInput", async () => {
  const base = aggregateInput();
  const baseRecord = base.report.records[0];
  if (baseRecord === undefined) throw new Error("base record missing");
  const db: ReportDatabase = {
    first<T>(command: SqlCommand): Promise<T | null> {
      const result = command.sql.includes("FROM monitored_domain") ? { is_active: 1 } : null;
      return Promise.resolve(result as T | null);
    },
    batch: () => Promise.reject(new Error("database must not be written")),
  };

  await expect(
    writeAggregateReport(db, {
      ...base,
      report: {
        ...base.report,
        records: [{ ...baseRecord, row: { ...baseRecord.row, count: -5 } }],
      },
    }),
  ).rejects.toMatchObject({ kind: "malformed-input", code: "invalid-payload" });
});
