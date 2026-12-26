import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { gzipSync, zipSync } from "fflate";
import { expect, it, vi } from "vitest";
import type { IngestMessage } from "../../src/shared/types";
import { createArchiveMetadata } from "../../src/storage/archive";
import { replayPreResolutionArchives } from "../../src/storage/pre-resolution-replay";
import {
  claimPreResolutionProcessing,
  clearPreResolutionArchive,
  type PreResolutionArchiveDatabase,
  type PreResolutionSqlCommand,
  releasePreResolutionProcessing,
} from "../../src/storage/pre-resolution-retention";
import { PermanentQueueFailure } from "../../src/storage/queue-consumer";
import { createRecipientResolvingProcessor } from "../../src/storage/recipient-resolver";
import {
  createArchivedReportProcessor,
  rollupTriageIssues,
} from "../../src/storage/report-processor";
import type { ReportDatabase, SqlCommand } from "../../src/storage/report-writer";
import type { TriageDatabase, TriageSqlCommand } from "../../src/storage/triage";
import { loadMigrations } from "../support/migrated-database";

it("triages a successful parser result missing report_metadata.email as an internal processing failure", async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const failed = vi.fn<
    (message: { readonly r2Key: string }, stage: "decode" | "parse" | "storage") => Promise<void>
  >(() => Promise.resolve());
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateXml({ includeReporterEmail: false })),
    reports: unusedReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: {
      writeDataPoint(point): void {
        void point;
      },
    },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    now: () => new Date("2026-08-18T03:00:00.000Z"),
    telemetry: {
      parsed: () => Promise.resolve(),
      deduped: () => Promise.resolve(),
      unknown: () => Promise.resolve(),
      failed,
    },
  });

  let failure: unknown;
  try {
    await processor.process(
      {
        ...messageBody("missing-email"),
        r2Key: "raw/dmarc-aggregate/2026-08-18/missing-email.xml",
      },
      1,
    );
  } catch (error: unknown) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(PermanentQueueFailure);
  expect(failure).toMatchObject({ code: "broken-invariant" });
  expect(triageCommands).toHaveLength(1);
  expect(triageCommands[0]?.params[2]).toBe("example.invalid");
  expect(triageCommands[0]?.params).toEqual(
    expect.arrayContaining([
      "processing-failure",
      "broken-invariant",
      expect.stringContaining("report_metadata.email"),
    ]),
  );
  expect(triageCommands[0]?.params).not.toContain("malformed");
  expect(failed).toHaveBeenCalledOnce();
  expect(failed.mock.calls[0]?.[0].r2Key).toContain("missing-email");
  expect(failed.mock.calls[0]?.[1]).toBe("storage");
});

it("triages a ZIP entry budget rejection as an explicit permanent hostile-input outcome", async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const archive = zipSync(
    Object.fromEntries(
      Array.from({ length: 129 }, (_, index) => [
        `${String(index)}.xml`,
        new TextEncoder().encode("<feedback/>"),
      ]),
    ),
  );
  const processor = createArchivedReportProcessor({
    archive: archiveWith(archive),
    reports: unusedReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await expect(
    processor.process(
      {
        ...messageBody("zip-cardinality"),
        r2Key: "raw/dmarc-aggregate/2026-08-18/zip-cardinality.zip",
      },
      1,
    ),
  ).rejects.toMatchObject({
    code: "cardinality-budget-exceeded",
  });
  expect(triageCommands).toHaveLength(1);
  expect(triageCommands[0]?.params[2]).toBeNull();
  expect(triageCommands[0]?.params).toContain("cardinality-budget-exceeded");
});

it("stores a directly archived aggregate XML report", async () => {
  const reports = storingReportDatabase();
  const batch = vi.spyOn(reports, "batch");
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateXml({ includeReporterEmail: true })),
    reports,
    triage: capturingTriageDatabase(triageCommands),
    analytics: {
      writeDataPoint(point): void {
        void point;
      },
    },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process(
    {
      ...messageBody("direct-aggregate"),
      r2Key: "raw/dmarc-aggregate/2026-08-18/direct-aggregate.xml",
    },
    1,
  );

  expect(batch).toHaveBeenCalledOnce();
  expect(triageCommands).toHaveLength(1);
  expect(triageCommands[0]?.sql).toContain("reprocess_status = 'resolved'");
  expect(triageCommands[0]?.params).toEqual([
    "default",
    "raw/dmarc-aggregate/2026-08-18/direct-aggregate.xml",
    0,
    expect.any(String),
  ]);
});

it("hands only observed double-fail aggregate rows to spoof clustering after source enrichment", async () => {
  const order: string[] = [];
  const enrichSource = vi.fn(async () => {
    order.push("enrichSource");
  });
  const observeSpoof = vi.fn(async () => {
    order.push("observeSpoof");
  });
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateXml({ includeReporterEmail: true, failAuth: true })),
    reports: storingReportDatabase(),
    triage: capturingTriageDatabase([]),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    enrichSource,
    observeSpoof,
  });

  await processor.process(
    {
      ...messageBody("spoof-observation"),
      r2Key: "raw/dmarc-aggregate/2026-08-18/spoof-observation.xml",
      ingestOrigin: "operator-upload",
    },
    1,
  );

  expect(order).toEqual(["enrichSource", "observeSpoof"]);
  expect(observeSpoof).toHaveBeenCalledOnce();
  expect(observeSpoof).toHaveBeenCalledWith([
    expect.objectContaining({
      tenantId: "default",
      observationKey: expect.stringMatching(/^\d+:0$/u),
      sourceIp: "192.0.2.1",
      volume: 1,
      verdict: "dkim-fail-spf-fail",
      policyDomain: "example.invalid",
      reporterOrg: "Synthetic Reporter",
      reportPeriodStart: "2026-08-17T00:00:00.000Z",
      reportPeriodEnd: "2026-08-18T00:00:00.000Z",
    }),
  ]);
});

it("does not emit spoof observations or source enrichment for an excluded unauthenticated aggregate report", async () => {
  const reports = storingReportDatabase();
  const batch = vi.spyOn(reports, "batch");
  const analyticsPoints: unknown[] = [];
  const enrichSource = vi.fn(async () => undefined);
  const observeSpoof = vi.fn(async () => undefined);
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateXml({ includeReporterEmail: true, failAuth: true })),
    reports,
    triage: capturingTriageDatabase([]),
    analytics: {
      writeDataPoint(point): void {
        analyticsPoints.push(point);
      },
    },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    enrichSource,
    observeSpoof,
  });

  await processor.process(
    {
      ...messageBody("excluded-spoof-observation"),
      r2Key: "raw/dmarc-aggregate/2026-08-18/excluded-spoof-observation.xml",
      ingestOrigin: "smtp",
    },
    1,
  );

  const commands = batch.mock.calls[0]?.[0] ?? [];
  const reportInsert = commands.find((command) => command.sql.includes("INSERT INTO report ("));
  expect(reportInsert?.params.at(-1)).toBe("exclude");
  expect(analyticsPoints).toEqual([]);
  expect(enrichSource).not.toHaveBeenCalled();
  expect(observeSpoof).not.toHaveBeenCalled();
});

it("flushes source enrichment and spoof observations per attachment before a later attachment fails", async () => {
  const reportA = aggregateXml({ includeReporterEmail: true, failAuth: true })
    .replace("synthetic-report", "synthetic-report-a")
    .replace("192.0.2.1", "192.0.2.10");
  const reportB = aggregateXml({ includeReporterEmail: true, failAuth: true })
    .replace("synthetic-report", "synthetic-report-b")
    .replace("192.0.2.1", "192.0.2.20");
  const multiAttachmentEmail = [
    "From: sender@example.invalid",
    "To: recipient@example.invalid",
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: application/xml",
    'Content-Disposition: attachment; filename="report-a.xml"',
    "",
    reportA,
    "--b",
    "Content-Type: application/xml",
    'Content-Disposition: attachment; filename="report-b.xml"',
    "",
    reportB,
    "--b--",
    "",
  ].join("\r\n");

  const baseReports = storingReportDatabase();
  const seenReportIds = new Set<string>();
  let failSecondAttachment = true;
  const reports: ReportDatabase = {
    first<T>(command: SqlCommand): Promise<T | null> {
      if (command.sql.includes("FROM report")) {
        const matched = [...seenReportIds].find((id) => command.params.includes(id));
        if (matched !== undefined) {
          return Promise.resolve({ id: 1, authenticity_status: "verified" } as T);
        }
      }
      return baseReports.first(command);
    },
    all: () => Promise.resolve([]),
    batch(commands) {
      if (commands.some((command) => command.params.includes("synthetic-report-b"))) {
        if (failSecondAttachment) {
          failSecondAttachment = false;
          return Promise.reject(new Error("D1_ERROR: transient write failure"));
        }
        seenReportIds.add("synthetic-report-b");
      } else if (commands.some((command) => command.params.includes("synthetic-report-a"))) {
        seenReportIds.add("synthetic-report-a");
      }
      return baseReports.batch(commands);
    },
  };

  const events: string[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(multiAttachmentEmail),
    reports,
    triage: capturingTriageDatabase([]),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    enrichSource: vi.fn(async ({ ip }) => {
      events.push(`enrich:${ip}`);
    }),
    observeSpoof: vi.fn(async (rows) => {
      for (const { sourceIp } of rows) events.push(`observe:${sourceIp}`);
    }),
  });

  const message = {
    ...messageBody("multi-attachment-spoof"),
    r2Key: "raw/dmarc-aggregate/2026-08-18/multi-attachment-spoof.eml",
    ingestOrigin: "operator-upload" as const,
  };

  await expect(processor.process(message, 1)).rejects.toThrow("transient write failure");
  expect(events).toEqual(["enrich:192.0.2.10", "observe:192.0.2.10"]);

  await processor.process(message, 2);
  expect(events).toEqual([
    "enrich:192.0.2.10",
    "observe:192.0.2.10",
    "enrich:192.0.2.20",
    "observe:192.0.2.20",
  ]);
});

it("routes a mailed gzip TLS-RPT part to its parser without a queue hint", async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(
      tlsRptGzipMessage({
        contentType: "application/tlsrpt+gzip",
        filename:
          "reporter.example.invalid!example.invalid!1786924800!1787011200!synthetic.json.gz",
        includeReportId: false,
      }),
    ),
    reports: unusedReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await expect(
    processor.process(
      {
        ...messageBody("mailed-tlsrpt-parser-entry"),
        r2Key: "raw/unknown/2026-08-18/mailed-tlsrpt-parser-entry.eml",
        reportTypeHint: "unknown",
      },
      1,
    ),
  ).rejects.toMatchObject({ code: "tlsrpt-parse-failed" });

  expect(triageCommands).toHaveLength(1);
  expect(triageCommands[0]?.params).toEqual(
    expect.arrayContaining(["malformed", "tlsrpt-parse-failed"]),
  );
  expect(triageCommands[0]?.params).not.toContain("unclassified-payload");
});

it.each([
  {
    contentType: "application/tlsrpt+gzip",
    filename: "reporter.example.invalid!example.invalid!1786924800!1787011200!synthetic.json.gz",
  },
  {
    contentType: "application/gzip",
    filename: "example.invalid!reporter.example.invalid!1786924800!1787011200.json.gz",
  },
  {
    contentType: "application/octet-stream",
    filename: "smtp-tls-report-example.invalid-2026-08-17.json.gz",
  },
])("stores a mailed gzip TLS-RPT carried as $contentType", async ({ contentType, filename }) => {
  const reports = storingReportDatabase();
  const batch = vi.spyOn(reports, "batch");
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(
      tlsRptGzipMessage({
        contentType,
        filename,
        includeReportId: true,
      }),
    ),
    reports,
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process(
    {
      ...messageBody("mailed-tlsrpt-stored"),
      r2Key: "raw/unknown/2026-08-18/mailed-tlsrpt-stored.eml",
      reportTypeHint: "unknown",
    },
    1,
  );

  expect(batch).toHaveBeenCalledOnce();
  expect(
    batch.mock.calls[0]?.[0].some(
      ({ sql }) => /INSERT INTO report\s*\(/u.test(sql) && sql.includes("'tlsrpt'"),
    ),
  ).toBe(true);
  expect(triageCommands).toHaveLength(1);
  expect(triageCommands[0]?.sql).toContain("reprocess_status = 'resolved'");
  expect(triageCommands[0]?.params).not.toContain("unclassified-payload");
});

it("keys post-parse TLS-RPT unmonitored triage by the parser-established policy domain", async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(
      tlsRptGzipMessage({
        contentType: "application/tlsrpt+gzip",
        filename:
          "reporter.example.invalid!example.invalid!1786924800!1787011200!synthetic.json.gz",
        includeReportId: true,
      }),
    ),
    reports: unmonitoredReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process(
    {
      ...messageBody("mailed-tlsrpt-unmonitored"),
      r2Key: "raw/unknown/2026-08-18/mailed-tlsrpt-unmonitored.eml",
      reportTypeHint: "unknown",
    },
    1,
  );

  const unmonitored = triageCommands.find(({ params }) => params.includes("unmonitored-domain"));
  expect(unmonitored?.params[2]).toBe("example.invalid");
});

it.each([
  {
    name: "entity-bearing output",
    attachmentBytes: gzipSync(
      new TextEncoder().encode('<!DOCTYPE report [<!ENTITY x "unsafe">]><report>&x;</report>'),
    ),
    errorCode: "doctype-or-entity",
    maxDecompressedBytes: 1024 * 1024,
  },
  {
    name: "oversized output",
    attachmentBytes: gzipSync(new Uint8Array(2048).fill(0x41)),
    errorCode: "decompressed-size-exceeded",
    maxDecompressedBytes: 1024,
  },
  {
    name: "deeply nested output",
    attachmentBytes: nestedGzip(new TextEncoder().encode("{}"), 6),
    errorCode: "container-depth-exceeded",
    maxDecompressedBytes: 1024 * 1024,
  },
])(
  "rejects a mailed TLS-RPT $name before its parser runs",
  async ({ attachmentBytes, errorCode, maxDecompressedBytes }) => {
    const triageCommands: TriageSqlCommand[] = [];
    const processor = createArchivedReportProcessor({
      archive: archiveWith(
        tlsRptGzipMessage({
          contentType: "application/gzip",
          filename:
            "reporter.example.invalid!example.invalid!1786924800!1787011200!hostile.json.gz",
          includeReportId: true,
          attachmentBytes,
        }),
      ),
      reports: unusedReportDatabase(),
      triage: capturingTriageDatabase(triageCommands),
      analytics: { writeDataPoint: () => undefined },
      rollupBudgetFactory: () => ({ remaining: 250 }),
      maxDecompressedBytes,
    });

    await expect(
      processor.process(
        {
          ...messageBody("mailed-tlsrpt-hostile"),
          r2Key: "raw/unknown/2026-08-18/mailed-tlsrpt-hostile.eml",
          reportTypeHint: "unknown",
        },
        1,
      ),
    ).rejects.toMatchObject({ code: errorCode });

    expect(triageCommands).toHaveLength(1);
    expect(triageCommands[0]?.params).toEqual(expect.arrayContaining(["malformed", errorCode]));
    expect(triageCommands[0]?.params).not.toContain("unclassified-payload");
  },
);

it("dispatches and stores a pre-RFC-9991 failure report with compatibility warnings", async () => {
  const reports = storingReportDatabase();
  const batch = vi.spyOn(reports, "batch");
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(failureMessage({ includeAuthFailure: true })),
    reports,
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process(
    {
      ...messageBody("failure-stored"),
      r2Key: "raw/dmarc-failure/2026-08-18/failure-stored.eml",
      reportTypeHint: "dmarc-failure",
    },
    1,
  );

  expect(batch).toHaveBeenCalledOnce();
  const commands = batch.mock.calls[0]?.[0] ?? [];
  expect(commands.some(({ sql }) => sql.includes("dmarc_failure_report"))).toBe(true);
  expect(
    commands.some(
      ({ sql, params }) => sql.includes("report_warning") && params.includes("pre-rfc9991-field"),
    ),
  ).toBe(true);
  const persisted = JSON.stringify(commands.map(({ params }) => params));
  expect(persisted).not.toContain("private-sender");
  expect(persisted).not.toContain("private-recipient");
  expect(persisted).not.toContain("private subject");
  expect(persisted).not.toContain("private body");
  expect(triageCommands).toHaveLength(1);
  expect(triageCommands.every(({ params }) => !params.includes("unsupported"))).toBe(true);
  expect(triageCommands.every(({ params }) => !params.includes("unclassified-payload"))).toBe(true);
});

it("records duplicate failure receipts as resolved expiry references", async () => {
  const reports = duplicateFailureReportDatabase();
  const batch = vi.spyOn(reports, "batch");
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(failureMessage({ includeAuthFailure: true })),
    reports,
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    now: () => new Date("2026-08-18T03:00:00.000Z"),
  });
  const pointer = {
    ...messageBody("failure-duplicate"),
    r2Key: "raw/unknown/2026-08-18/failure-duplicate.eml",
    reportTypeHint: "dmarc-failure" as const,
  };

  await processor.process(pointer, 2);

  expect(batch).not.toHaveBeenCalled();
  const durableReferences = triageCommands.filter(({ sql }) =>
    sql.includes("INSERT INTO ingest_triage"),
  );
  expect(durableReferences.length).toBeGreaterThan(0);
  expect(durableReferences.every(({ sql }) => sql.includes("reprocess_status = 'resolved'"))).toBe(
    true,
  );
  expect(durableReferences.every(({ params }) => params.includes("duplicate"))).toBe(true);
  expect(durableReferences.every(({ params }) => params[2] === "example.invalid")).toBe(true);
  const persisted = JSON.stringify(durableReferences);
  expect(persisted).toContain(pointer.r2Key);
  expect(persisted).not.toContain("private-sender");
  expect(persisted).not.toContain("private-recipient");
});

it.each(["failure-first", "aggregate-first"] as const)(
  "treats a mixed %s message as failure-sensitive before writing any report",
  async (order) => {
    const reports = storingReportDatabase();
    const batch = vi.spyOn(reports, "batch");
    const processor = createArchivedReportProcessor({
      archive: archiveWith(mixedFailureMessage(order)),
      reports,
      triage: capturingTriageDatabase([]),
      analytics: { writeDataPoint: () => undefined },
      rollupBudgetFactory: () => ({ remaining: 250 }),
      maxDecompressedBytes: 1024 * 1024,
    });

    await expect(
      processor.process(
        {
          ...messageBody(`mixed-${order}`),
          reportTypeHint: "unknown",
        },
        1,
      ),
    ).rejects.toMatchObject({ code: "failure-parse-failed" });

    expect(batch).not.toHaveBeenCalled();
  },
);

it("triages every attachment when a failure hint has no failure child", async () => {
  const reports = storingReportDatabase();
  const batch = vi.spyOn(reports, "batch");
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(hintedFailureWithoutFailureChildMessage()),
    reports,
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await expect(
    processor.process(
      {
        ...messageBody("hinted-failure-missing-child"),
        r2Key: "raw/unknown/2026-08-18/hinted-failure-missing-child.eml",
        reportTypeHint: "dmarc-failure",
      },
      1,
    ),
  ).rejects.toMatchObject({ code: "failure-child-missing" });

  expect(batch).not.toHaveBeenCalled();
  const auditRows = triageCommands.filter(({ sql }) => sql.includes("INSERT INTO ingest_triage"));
  expect(auditRows).toHaveLength(2);
  expect(auditRows.every(({ params }) => params.includes("failure-child-missing"))).toBe(true);
  expect(auditRows.every(({ params }) => params[2] === null)).toBe(true);
  expect(auditRows.every(({ params }) => params[7] === null)).toBe(true);
  expect(auditRows.every(({ params }) => params[8] === null)).toBe(true);
  const persisted = JSON.stringify(auditRows);
  expect(persisted).not.toContain("sender@");
  expect(persisted).not.toContain("recipient@");
  expect(persisted).not.toContain("aggregate.xml");
  expect(persisted).not.toContain("tls.json");
});

it("stores every report child from a failure-sensitive mixed archive", async () => {
  const reports = storingReportDatabase();
  const batch = vi.spyOn(reports, "batch");
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(mixedStoredReportsMessage()),
    reports,
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });
  const pointer = {
    ...messageBody("mixed-stored-children"),
    r2Key: "raw/unknown/2026-08-18/mixed-stored-children.eml",
    reportTypeHint: "unknown" as const,
  };

  await processor.process(pointer, 1);

  const reportInserts = batch.mock.calls.flatMap(([commands]) =>
    commands.filter(({ sql }) => /INSERT INTO report\s*\(/u.test(sql)),
  );
  expect(reportInserts.map(({ sql }) => reportTypeFromInsert(sql))).toEqual([
    "dmarc-failure",
    "dmarc-aggregate",
    "tlsrpt",
  ]);
  expect(reportInserts.every(({ params }) => params.includes(pointer.r2Key))).toBe(true);
  expect(JSON.stringify(batch.mock.calls.map(([commands]) => commands))).not.toContain(
    "sender@example.invalid",
  );
  expect(triageCommands).toHaveLength(3);
  expect(triageCommands.every(({ sql }) => sql.includes("reprocess_status = 'resolved'"))).toBe(
    true,
  );
});

it("triages a malformed failure report with safe warnings and no unsupported outcome", async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(failureMessage({ includeAuthFailure: false })),
    reports: unusedReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await expect(
    processor.process(
      {
        ...messageBody("failure-malformed"),
        r2Key: "raw/dmarc-failure/2026-08-18/failure-malformed.eml",
        reportTypeHint: "dmarc-failure",
      },
      1,
    ),
  ).rejects.toMatchObject({ code: "failure-parse-failed" });

  expect(triageCommands).toHaveLength(1);
  const serialized = JSON.stringify(triageCommands.map(({ params }) => params));
  expect(triageCommands[0]?.params).toEqual(
    expect.arrayContaining(["malformed", "failure-parse-failed"]),
  );
  expect(serialized).toContain("missing-required-field");
  expect(new Set(String(triageCommands[0]?.params[16]).split(","))).toEqual(
    new Set(["missing-required-field", "pre-rfc9991-field"]),
  );
  expect(serialized).not.toContain("unclassified-payload");
  expect(serialized).not.toContain("unsupported");
  expect(serialized).not.toContain("sender@");
  expect(serialized).not.toContain("recipient@");
  expect(serialized).not.toContain("private-");
});

it("discards failure-report attachment metadata from triage", async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(
      failureMessage({
        includeAuthFailure: false,
        attachmentFilename: "private-sender@example.invalid.eml",
      }),
    ),
    reports: unusedReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await expect(
    processor.process(
      {
        ...messageBody("failure-hostile-metadata"),
        r2Key: "raw/dmarc-failure/2026-08-18/hostile-metadata.eml",
        reportTypeHint: "dmarc-failure",
      },
      1,
    ),
  ).rejects.toMatchObject({ code: "failure-parse-failed" });

  expect(triageCommands).toHaveLength(1);
  expect(triageCommands.every(({ params }) => params[2] === null)).toBe(true);
  expect(triageCommands.every(({ params }) => params[7] === null)).toBe(true);
  expect(triageCommands.every(({ params }) => params[8] === null)).toBe(true);
  expect(JSON.stringify(triageCommands.map(({ params }) => params))).not.toContain(
    "private-sender",
  );
});

it("retries when the exceptional triage-resolution write fails after storage", async () => {
  const reports = storingReportDatabase();
  const batch = vi.spyOn(reports, "batch");
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateXml({ includeReporterEmail: true })),
    reports,
    triage: {
      run: () => Promise.resolve({ changes: 1 }),
      all: () => Promise.reject(new Error("triage resolve unavailable")),
      first: () => Promise.resolve(null),
    },
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await expect(
    processor.process(
      {
        ...messageBody("direct-resolve-failure"),
        r2Key: "raw/dmarc-aggregate/2026-08-18/direct-resolve-failure.xml",
      },
      1,
    ),
  ).rejects.toThrow("triage resolve unavailable");
  expect(batch).toHaveBeenCalledOnce();
});

it("triages an entity-bearing directly archived payload as permanent", async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(
      '<!DOCTYPE feedback [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><feedback>&xxe;</feedback>',
    ),
    reports: unusedReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: {
      writeDataPoint(point): void {
        void point;
      },
    },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    now: () => new Date("2026-08-18T03:00:00.000Z"),
  });

  let failure: unknown;
  try {
    await processor.process(
      {
        ...messageBody("direct-entity"),
        r2Key: "raw/unknown/2026-08-18/direct-entity.xml",
        reportTypeHint: "unknown",
      },
      1,
    );
  } catch (error: unknown) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(PermanentQueueFailure);
  expect(failure).toMatchObject({ code: "doctype-or-entity" });
  expect(triageCommands).toHaveLength(1);
  expect(triageCommands[0]?.params).toEqual(
    expect.arrayContaining(["malformed", "doctype-or-entity"]),
  );
});

it("rejects a replayed entity-bearing pointer before it reaches report storage", async () => {
  const r2Key = "raw/unknown/2026-09-01/01ARZ3NDEKTSV4RRFFQ69G5FAV.xml";
  const now = Date.parse("2026-09-06T00:00:00Z");
  const payload =
    '<!DOCTYPE feedback [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><feedback>&xxe;</feedback>';
  const database = preResolutionReplayDatabase(r2Key);
  const sent: IngestMessage[] = [];
  const reportReads: SqlCommand[] = [];
  const reportWrites: (readonly SqlCommand[])[] = [];
  const triageCommands: TriageSqlCommand[] = [];
  const archive = {
    head: async () => ({
      customMetadata: createArchiveMetadata({
        envelopeFrom: "sender@example.invalid",
        envelopeTo: `${"a".repeat(48)}@reports.example.invalid`,
        messageId: null,
        receivedAt: "2026-09-01T00:00:00.000Z",
        rawSize: new TextEncoder().encode(payload).byteLength,
        sha256: "a".repeat(64),
      }),
    }),
    get: async () => ({
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(payload));
          controller.close();
        },
      }),
    }),
  };
  const reportProcessor = createArchivedReportProcessor({
    archive,
    reports: {
      first<T>(command: SqlCommand): Promise<T | null> {
        reportReads.push(command);
        return Promise.resolve(null);
      },
      batch(commands: readonly SqlCommand[]): Promise<void> {
        reportWrites.push(commands);
        return Promise.resolve();
      },
    },
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });
  const processor = createRecipientResolvingProcessor({
    processor: reportProcessor,
    directory: {
      resolve: async () => ({
        status: "resolved",
        tenantId: "tenant-entity",
        policyDomain: "example.invalid",
        ingestMode: "central",
      }),
    },
    reportingDomain: "reports.example.invalid",
    recordPreResolution: async () => {
      throw new Error("resolved replay must not re-park");
    },
    clearPreResolution: async (message) => {
      await clearPreResolutionArchive(database, message.r2Key);
    },
    claimPreResolution: (message) =>
      claimPreResolutionProcessing(database, {
        r2Key: message.r2Key,
        now: now + 1,
        claimToken: "hostile-replay-consumer",
      }),
    releasePreResolution: async (message, claimToken) => {
      await releasePreResolutionProcessing(database, { r2Key: message.r2Key, claimToken });
    },
  });

  await expect(
    replayPreResolutionArchives({
      database,
      archive,
      queue: { send: async (message) => void sent.push(message) },
      now,
    }),
  ).resolves.toMatchObject({ replayed: 1 });

  const replayed = sent[0];
  if (replayed === undefined) throw new Error("replay did not enqueue the archived pointer");
  await expect(processor.process(replayed, 1)).rejects.toMatchObject({
    code: "doctype-or-entity",
  });

  expect(reportReads).toEqual([]);
  expect(reportWrites).toEqual([]);
  expect(triageCommands[0]?.params).toEqual(
    expect.arrayContaining(["malformed", "doctype-or-entity"]),
  );
  database.close();
});

function preResolutionReplayDatabase(
  r2Key: string,
): PreResolutionArchiveDatabase & { readonly close: () => void } {
  const sqlite = new DatabaseSync(":memory:");
  loadMigrations(sqlite);
  sqlite
    .prepare(
      `INSERT INTO pre_resolution_ingest_archive
        (r2_key, received_at, resolution_outcome, first_observed_at)
       VALUES (?, ?, 'unknown', ?)`,
    )
    .run(r2Key, "2026-09-01T00:00:00.000Z", "2026-09-01T00:00:00.000Z");
  return {
    async all<T>(command: PreResolutionSqlCommand) {
      return sqlite
        .prepare(command.sql)
        .all(...(command.params as readonly SQLInputValue[])) as T[];
    },
    run: async (command) => ({
      changes: Number(
        sqlite.prepare(command.sql).run(...(command.params as readonly SQLInputValue[])).changes,
      ),
    }),
    batch: async (commands) => {
      for (const command of commands)
        sqlite.prepare(command.sql).run(...(command.params as readonly SQLInputValue[]));
    },
    close: () => sqlite.close(),
  };
}

it("enforces the configured raw ceiling on a directly archived payload", async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith("<feedback><report_metadata/><policy_published/></feedback>"),
    reports: unusedReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxRawBytes: 8,
    maxDecompressedBytes: 1024 * 1024,
  });

  await expect(
    processor.process(
      {
        ...messageBody("direct-too-large"),
        r2Key: "raw/unknown/2026-08-18/direct-too-large.xml",
      },
      1,
    ),
  ).rejects.toMatchObject({ code: "compressed-size-exceeded" });
  expect(triageCommands).toHaveLength(1);
});

it("gives each queue message a fresh rollup budget", async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const points: unknown[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateMessage({ includeReporterEmail: true })),
    reports: storingReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: {
      writeDataPoint(point): void {
        points.push(point);
      },
    },
    rollupBudgetFactory: () => ({ remaining: 1 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process({ ...messageBody("first"), ingestOrigin: "operator-upload" }, 1);
  await processor.process({ ...messageBody("second"), ingestOrigin: "operator-upload" }, 1);

  expect(points).toHaveLength(2);
  expect(triageCommands.some((command) => command.params.includes("rollup-cap-exceeded"))).toBe(
    false,
  );
});

it("keys aggregate rollup triage by the parser-established policy domain", async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateMessage({ includeReporterEmail: true })),
    reports: storingReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 0 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process({ ...messageBody("rollup-domain"), ingestOrigin: "operator-upload" }, 1);

  const overflow = triageCommands.find(({ params }) => params.includes("rollup-cap-exceeded"));
  expect(overflow?.params[2]).toBe("example.invalid");
});

it("stores one report row when the same parsed queue pointer is replayed", async () => {
  const reportRows: StoredReportRow[] = [];
  const analyticsPoints: unknown[] = [];
  const enrichedSources: unknown[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateMessage({ includeReporterEmail: true })),
    reports: replayAwareReportDatabase(reportRows),
    triage: capturingTriageDatabase([]),
    analytics: {
      writeDataPoint(point): void {
        analyticsPoints.push(point);
      },
    },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    enrichSource(source): Promise<void> {
      enrichedSources.push(source);
      return Promise.resolve();
    },
  });
  const pointer = { ...messageBody("replayed"), ingestOrigin: "operator-upload" as const };

  await processor.process(pointer, 1);
  await processor.process(pointer, 2);

  expect(reportRows).toHaveLength(1);
  expect(reportRows[0]).toMatchObject({
    tenantId: "default",
    reporterEmail: "reports@reporter.example.invalid",
    externalReportId: "synthetic-report",
  });
  expect(analyticsPoints).toHaveLength(1);
  expect(enrichedSources).toEqual([
    {
      tenantId: "default",
      ip: "192.0.2.1",
      observedAt: "2026-08-18T01:00:00.000Z",
    },
  ]);
});

it("records a resolved expiry reference when a second raw key carries the same aggregate", async () => {
  const reportRows: StoredReportRow[] = [];
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateMessage({ includeReporterEmail: true })),
    reports: replayAwareReportDatabase(reportRows),
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process(
    {
      ...messageBody("first-receipt"),
      r2Key: "raw/dmarc-aggregate/2026-08-18/first-receipt.eml",
      ingestOrigin: "operator-upload",
    },
    1,
  );
  await processor.process(
    {
      ...messageBody("duplicate-receipt"),
      r2Key: "raw/dmarc-aggregate/2026-08-18/duplicate-receipt.eml",
      ingestOrigin: "operator-upload",
    },
    1,
  );

  expect(reportRows).toHaveLength(1);
  const duplicate = triageCommands.find(({ params }) => params.includes("duplicate-report"));
  expect(duplicate?.sql).toContain("reprocess_status = 'resolved'");
  expect(duplicate?.params).toEqual(
    expect.arrayContaining([
      "raw/dmarc-aggregate/2026-08-18/duplicate-receipt.eml",
      "example.invalid",
      "duplicate",
      "dmarc-aggregate",
      "duplicate-report",
    ]),
  );
});

it("turns failed and overflowed rollups into explicit triage issues", () => {
  expect(rollupTriageIssues({ failed: 2, overflow: 3 })).toEqual([
    {
      kind: "rollup-failed",
      errorCode: "rollup-write-failed",
      errorDetail: "2 rollup points failed to write",
    },
    {
      kind: "rollup-overflow",
      errorCode: "rollup-cap-exceeded",
      errorDetail: "3 rollup points require reprocessing",
    },
  ]);
});

it("keeps a stored report usable when optional source enrichment fails", async () => {
  const reports = storingReportDatabase();
  const batch = vi.spyOn(reports, "batch");
  const processor = createArchivedReportProcessor({
    archive: archiveWith(aggregateMessage({ includeReporterEmail: true })),
    reports,
    triage: capturingTriageDatabase([]),
    analytics: {
      writeDataPoint(point): void {
        void point;
      },
    },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    enrichSource: () => Promise.reject(new Error("source store unavailable")),
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  });

  await processor.process(messageBody("enrichment-failed"), 1);
  expect(batch).toHaveBeenCalledOnce();
});

it.each([
  ["aggregate", aggregateXml({ includeReporterEmail: true })],
  ["failure", failureMessage({ includeAuthFailure: true })],
  ["unknown JSON", '{"other":true}'],
])("rejects %s submitted via http-tlsrpt without writing DMARC rows", async (_, payload) => {
  const triageCommands: TriageSqlCommand[] = [];
  const gzippedPayload = gzipSync(new TextEncoder().encode(payload));
  const processor = createArchivedReportProcessor({
    archive: archiveWith(gzippedPayload),
    reports: unusedReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await expect(
    processor.process(
      {
        ...messageBody("spoofed-http-tlsrpt"),
        r2Key: "raw/tlsrpt/2026-08-18/01K2SPOOF00000000000000000.gz",
        reportTypeHint: "tlsrpt",
        envelopeFrom: "",
        envelopeTo: "",
        ingestOrigin: "http-tlsrpt",
      },
      1,
    ),
  ).rejects.toBeInstanceOf(PermanentQueueFailure);

  expect(triageCommands).toHaveLength(1);
  expect(triageCommands[0]?.params).toEqual(
    expect.arrayContaining(["malformed", "http-tlsrpt-non-tlsrpt-payload"]),
  );
});

it("stores HTML failure reports containing <!DOCTYPE html> without triggering XML DOCTYPE rejection", async () => {
  const htmlArf = [
    "From: reporter@example.invalid",
    "To: reports@example.invalid",
    'Content-Type: multipart/report; report-type=feedback-report; boundary="html-arf"',
    "",
    "--html-arf",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<!DOCTYPE html><html><body><p>DMARC failure</p></body></html>",
    "--html-arf",
    "Content-Type: message/feedback-report",
    "",
    "Feedback-Type: auth-failure",
    "User-Agent: report-generator/1.0",
    "Version: 1",
    "Auth-Failure: dmarc",
    "Identity-Alignment: none",
    "Reported-Domain: example.invalid",
    "--html-arf",
    "Content-Type: message/rfc822",
    "",
    "From: sender@example.invalid",
    "Content-Type: text/html",
    "",
    "<!DOCTYPE html><html><body>Original failing HTML email</body></html>",
    "--html-arf--",
    "",
  ].join("\r\n");
  const reports = storingReportDatabase();
  const batch = vi.spyOn(reports, "batch");
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(htmlArf),
    reports,
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process(
    {
      ...messageBody("html-failure-report"),
      reportTypeHint: "dmarc-failure",
    },
    1,
  );

  expect(batch).toHaveBeenCalledOnce();
});

it("stores only closed error codes (never raw exception text) in failure-sensitive triage", async () => {
  const triageCommands: TriageSqlCommand[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveWith(new Uint8Array(2048).fill(0x41)),
    reports: unusedReportDatabase(),
    triage: capturingTriageDatabase(triageCommands),
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxRawBytes: 512,
    maxDecompressedBytes: 1024,
  });

  await expect(
    processor.process(
      {
        ...messageBody("oversized-failure-eml"),
        r2Key: "raw/dmarc-failure/2026-08-18/01K2OVER000000000000000000.eml",
        reportTypeHint: "dmarc-failure",
      },
      1,
    ),
  ).rejects.toMatchObject({
    code: "compressed-size-exceeded",
    detail: "compressed-size-exceeded",
  });

  expect(triageCommands).toHaveLength(1);
  expect(triageCommands[0]?.params).toContain("compressed-size-exceeded");
  expect(JSON.stringify(triageCommands[0]?.params)).not.toContain("exceeds 512 bytes");
});

function archiveWith(source: string | Uint8Array) {
  return {
    get(): Promise<{ body: ReadableStream<Uint8Array> }> {
      const bytes = typeof source === "string" ? new TextEncoder().encode(source) : source;
      return Promise.resolve({
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      });
    },
  };
}

function unusedReportDatabase(): ReportDatabase {
  return {
    first: () => Promise.reject(new Error("database should not be queried")),
    batch: () => Promise.reject(new Error("database should not be queried")),
  };
}

function storingReportDatabase(): ReportDatabase {
  return {
    first<T>(command: SqlCommand): Promise<T | null> {
      const result = command.sql.includes("INSERT INTO dmarc_aggregate_arrival")
        ? aggregateArrivalRow(command)
        : command.sql.includes("FROM monitored_domain")
          ? { tenant_id: "default", is_active: 1 }
          : null;
      return Promise.resolve(result as T | null);
    },
    batch: () => Promise.resolve(),
  };
}

function unmonitoredReportDatabase(): ReportDatabase {
  return {
    first<T>(command: SqlCommand): Promise<T | null> {
      const result = command.sql.includes("FROM monitored_domain")
        ? { tenant_id: "default", is_active: 0 }
        : null;
      return Promise.resolve(result as T | null);
    },
    batch: () => Promise.reject(new Error("unmonitored report must not be written")),
  };
}

function duplicateFailureReportDatabase(): ReportDatabase {
  return {
    first<T>(command: SqlCommand): Promise<T | null> {
      const result = command.sql.includes("FROM monitored_domain")
        ? { tenant_id: "default", is_active: 1 }
        : command.sql.includes("SELECT id FROM report")
          ? { id: 77 }
          : null;
      return Promise.resolve(result as T | null);
    },
    batch: () => Promise.reject(new Error("duplicate must not be rewritten")),
  };
}

function reportTypeFromInsert(sql: string): string {
  for (const reportType of ["dmarc-failure", "dmarc-aggregate", "tlsrpt"] as const) {
    if (sql.includes(`'${reportType}'`)) return reportType;
  }
  throw new Error("report insert has no recognised report type");
}

interface StoredReportRow {
  readonly id: number;
  readonly tenantId: string;
  readonly reporterEmail: string;
  readonly externalReportId: string;
  readonly periodStart: number;
  readonly periodEnd: number;
}

function replayAwareReportDatabase(rows: StoredReportRow[]): ReportDatabase {
  return {
    all: () => Promise.resolve([]),
    first<T>(command: SqlCommand): Promise<T | null> {
      let result: Record<string, unknown> | null = null;
      if (command.sql.includes("INSERT INTO dmarc_aggregate_arrival")) {
        result = aggregateArrivalRow(command);
      } else if (command.sql.includes("FROM monitored_domain")) {
        result = { is_active: 1 };
      } else if (command.sql.includes("FROM report")) {
        const [tenantId, reporterEmail, externalReportId, periodStart, periodEnd] = command.params;
        const row = rows.find(
          (candidate) =>
            candidate.tenantId === tenantId &&
            candidate.reporterEmail === reporterEmail &&
            candidate.externalReportId === externalReportId &&
            candidate.periodStart === periodStart &&
            candidate.periodEnd === periodEnd,
        );
        result = row === undefined ? null : { id: row.id };
      }
      return Promise.resolve((result ?? null) as T | null);
    },
    batch(commands: readonly SqlCommand[]): Promise<void> {
      const insert = commands.find((command) => command.sql.includes("INSERT INTO report"));
      if (insert === undefined) throw new Error("report insert is required");
      rows.push({
        id: requiredNumber(insert.params[0]),
        tenantId: requiredString(insert.params[1]),
        reporterEmail: requiredString(insert.params[3]),
        externalReportId: requiredString(insert.params[4]),
        periodStart: requiredNumber(insert.params[7]),
        periodEnd: requiredNumber(insert.params[8]),
      });
      return Promise.resolve();
    },
  };
}

function aggregateArrivalRow(command: SqlCommand): Record<string, unknown> {
  return {
    tenant_id: command.params[0],
    r2_key: command.params[1],
    policy_domain: command.params[2],
    received_at: command.params[3],
    parsed_at: command.params[4],
  };
}

function requiredString(value: unknown): string {
  if (typeof value !== "string") throw new Error("string value is required");
  return value;
}

function requiredNumber(value: unknown): number {
  if (typeof value !== "number") throw new Error("number value is required");
  return value;
}

function capturingTriageDatabase(commands: TriageSqlCommand[]): TriageDatabase {
  return {
    run(command): Promise<{ changes: number }> {
      commands.push(command);
      return Promise.resolve({ changes: 1 });
    },
    all<T>(command: TriageSqlCommand): Promise<readonly T[]> {
      commands.push(command);
      return Promise.resolve([{ id: 1 }] as unknown as readonly T[]);
    },
    first: () => Promise.resolve(null),
  };
}

function messageBody(suffix: string) {
  return {
    tenantId: "default",
    r2Key: `raw/dmarc-aggregate/2026-08-18/${suffix}.eml`,
    reportTypeHint: "dmarc-aggregate" as const,
    envelopeFrom: "sender@example.invalid",
    envelopeTo: "recipient@example.invalid",
    messageId: null,
    receivedAt: "2026-08-18T01:00:00.000Z",
    rawSize: 3,
    sha256: "a".repeat(64),
  };
}

function aggregateMessage(options: { includeReporterEmail: boolean }): string {
  const xml = aggregateXml(options);
  return [
    "From: sender@example.invalid",
    "To: recipient@example.invalid",
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: application/xml",
    'Content-Disposition: attachment; filename="report.xml"',
    "",
    xml,
    "--b--",
    "",
  ].join("\r\n");
}

function aggregateXml(options: { includeReporterEmail: boolean; failAuth?: boolean }): string {
  const email = options.includeReporterEmail
    ? "<email>reports@reporter.example.invalid</email>"
    : "";
  return `<feedback>
    <report_metadata>
      <org_name>Synthetic Reporter</org_name>
      ${email}
      <report_id>synthetic-report</report_id>
      <date_range><begin>1786924800</begin><end>1787011200</end></date_range>
    </report_metadata>
    <policy_published><domain>example.invalid</domain><p>none</p></policy_published>
    <record>
      <row><source_ip>192.0.2.1</source_ip><count>1</count>
        <policy_evaluated><disposition>none</disposition><dkim>${options.failAuth === true ? "fail" : "pass"}</dkim><spf>${options.failAuth === true ? "fail" : "pass"}</spf></policy_evaluated>
      </row>
      <identifiers><header_from>example.invalid</header_from></identifiers>
      <auth_results/>
    </record>
  </feedback>`;
}

function tlsRptGzipMessage(options: {
  contentType: string;
  filename: string;
  includeReportId: boolean;
  attachmentBytes?: Uint8Array;
}): string {
  const report = {
    "organization-name": "Synthetic Transport Reporter",
    "date-range": {
      "start-datetime": "2026-08-17T00:00:00Z",
      "end-datetime": "2026-08-17T23:59:59Z",
    },
    "contact-info": "reports@reporter.example.invalid",
    ...(options.includeReportId ? { "report-id": "synthetic-mailed-tlsrpt" } : {}),
    policies: [
      {
        policy: {
          "policy-type": "sts",
          "policy-string": ["version: STSv1", "mode: testing"],
          "policy-domain": "example.invalid",
        },
        summary: {
          "total-successful-session-count": 1,
          "total-failure-session-count": 0,
        },
      },
    ],
  };
  const compressed =
    options.attachmentBytes ?? gzipSync(new TextEncoder().encode(JSON.stringify(report)));
  return [
    "From: sender@reporter.example.invalid",
    "To: reports@example.invalid",
    "Subject: Report Domain: example.invalid Submitter: reporter.example.invalid",
    "TLS-Report-Domain: example.invalid",
    "TLS-Report-Submitter: reporter.example.invalid",
    "MIME-Version: 1.0",
    'Content-Type: multipart/report; report-type="tlsrpt"; boundary="tls-report"',
    "",
    "--tls-report",
    "Content-Type: text/plain; charset=us-ascii",
    "",
    "Synthetic SMTP TLS report",
    "--tls-report",
    `Content-Type: ${options.contentType}`,
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: attachment; filename="${options.filename}"`,
    "",
    base64Encode(compressed),
    "--tls-report--",
    "",
  ].join("\r\n");
}

function base64Encode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function nestedGzip(bytes: Uint8Array, depth: number): Uint8Array {
  let nested = bytes;
  for (let index = 0; index < depth; index += 1) nested = gzipSync(nested);
  return nested;
}

function failureMessage(options: {
  includeAuthFailure: boolean;
  attachmentFilename?: string;
}): string {
  return [
    "From: sender@example.invalid",
    "To: recipient@example.invalid",
    "MIME-Version: 1.0",
    'Content-Type: multipart/report; report-type=feedback-report; boundary="arf"',
    "",
    "--arf",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "private diagnostic",
    "--arf",
    "Content-Type: message/feedback-report",
    ...(options.attachmentFilename === undefined
      ? []
      : [`Content-Disposition: attachment; filename="${options.attachmentFilename}"`]),
    "",
    "Feedback-Type: auth-failure",
    "User-Agent: report-generator/1.0",
    "Version: 1",
    ...(options.includeAuthFailure ? ["Auth-Failure: dmarc"] : []),
    "Original-Envelope-Id: synthetic-failure",
    "Reporting-MTA: dns; receiver.example.invalid",
    "Original-Mail-From: private-sender@sender.example.invalid",
    "Original-Rcpt-To: private-recipient@recipient.example.invalid",
    "Reported-Domain: example.invalid",
    "Source-IP: 192.0.2.8",
    "--arf",
    "Content-Type: text/rfc822-headers",
    "",
    "From: private-sender@sender.example.invalid",
    "To: private-recipient@recipient.example.invalid",
    "Subject: private subject",
    "--arf--",
    "",
  ].join("\r\n");
}

function mixedFailureMessage(order: "failure-first" | "aggregate-first"): string {
  const failurePart = [
    "Content-Type: message/feedback-report",
    "",
    "Feedback-Type: auth-failure",
    "User-Agent: report-generator/1.0",
    "Version: 1",
    "Auth-Failure: dmarc",
    "Original-Envelope-Id: mixed-failure",
    "Original-Mail-From: private-sender@sender.example.invalid",
    "Original-Rcpt-To: private-recipient@recipient.example.invalid",
    "Reported-Domain: example.invalid",
    "Source-IP: 192.0.2.8",
  ].join("\r\n");
  const aggregatePart = [
    "Content-Type: application/xml",
    'Content-Disposition: attachment; filename="aggregate.xml"',
    "",
    aggregateXml({ includeReporterEmail: true }),
  ].join("\r\n");
  const originalPart = [
    "Content-Type: message/rfc822",
    "",
    "From: private-sender@sender.example.invalid",
    "To: private-recipient@recipient.example.invalid",
    "Subject: private subject",
    "",
    "private body",
  ].join("\r\n");
  const parts =
    order === "failure-first"
      ? [failurePart, originalPart, aggregatePart]
      : [aggregatePart, failurePart, originalPart];
  return [
    "From: sender@example.invalid",
    "To: recipient@example.invalid",
    "MIME-Version: 1.0",
    'Content-Type: multipart/report; report-type=feedback-report; boundary="mixed"',
    "",
    ...parts.flatMap((part) => ["--mixed", part]),
    "--mixed--",
    "",
  ].join("\r\n");
}

function mixedStoredReportsMessage(): string {
  const tlsReport = JSON.stringify({
    "organization-name": "Synthetic Transport Reporter",
    "date-range": {
      "start-datetime": "2026-08-17T00:00:00Z",
      "end-datetime": "2026-08-17T23:59:59Z",
    },
    "contact-info": "reports@reporter.example.invalid",
    "report-id": "synthetic-tlsrpt-mixed",
    policies: [
      {
        policy: {
          "policy-type": "sts",
          "policy-string": ["version: STSv1", "mode: testing"],
          "policy-domain": "example.invalid",
        },
        summary: {
          "total-successful-session-count": 1,
          "total-failure-session-count": 0,
        },
      },
    ],
  });
  return [
    "From: sender@example.invalid",
    "To: recipient@example.invalid",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="mixed-reports"',
    "",
    "--mixed-reports",
    "Content-Type: message/rfc822",
    'Content-Disposition: attachment; filename="failure.eml"',
    "",
    failureMessage({ includeAuthFailure: true }),
    "--mixed-reports",
    "Content-Type: application/xml",
    'Content-Disposition: attachment; filename="aggregate.xml"',
    "",
    aggregateXml({ includeReporterEmail: true }),
    "--mixed-reports",
    "Content-Type: application/tlsrpt+json",
    'Content-Disposition: attachment; filename="tls.json"',
    "",
    tlsReport,
    "--mixed-reports--",
    "",
  ].join("\r\n");
}

function hintedFailureWithoutFailureChildMessage(): string {
  const tlsReport = JSON.stringify({
    "organization-name": "Synthetic Transport Reporter",
    "date-range": {
      "start-datetime": "2026-08-17T00:00:00Z",
      "end-datetime": "2026-08-17T23:59:59Z",
    },
    "contact-info": "reports@reporter.example.invalid",
    "report-id": "synthetic-tlsrpt-hinted-failure",
    policies: [
      {
        policy: {
          "policy-type": "sts",
          "policy-string": ["version: STSv1", "mode: testing"],
          "policy-domain": "example.invalid",
        },
        summary: {
          "total-successful-session-count": 1,
          "total-failure-session-count": 0,
        },
      },
    ],
  });
  return [
    "From: sender@example.invalid",
    "To: recipient@example.invalid",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="hinted-failure"',
    "",
    "--hinted-failure",
    "Content-Type: application/xml",
    'Content-Disposition: attachment; filename="aggregate.xml"',
    "",
    aggregateXml({ includeReporterEmail: true }),
    "--hinted-failure",
    "Content-Type: application/tlsrpt+json",
    'Content-Disposition: attachment; filename="tls.json"',
    "",
    tlsReport,
    "--hinted-failure--",
    "",
  ].join("\r\n");
}
