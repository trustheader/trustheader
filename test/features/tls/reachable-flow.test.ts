import type { DatabaseSync } from "node:sqlite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1TlsRptAnalyticsRepository } from "../../../src/features/tls/analytics-repository";
import { TlsRptAnalyticsView } from "../../../src/features/tls/analytics-view";
import { createArchivedReportProcessor } from "../../../src/storage/report-processor";
import type { ReportDatabase, SqlCommand } from "../../../src/storage/report-writer";
import { migratedDatabase } from "../../support/migrated-database";

it("carries a hostile-input-bounded TLS-RPT payload through storage into the reachable analytics view", async () => {
  const sqlite = migratedDatabase();
  onTestFinished(() => {
    sqlite.close();
  });
  sqlite.exec(`
    INSERT INTO monitored_domain (
      tenant_id, domain, added_at, ingest_mode, report_token, is_active
    ) VALUES (
      'default', 'example.invalid', '2026-08-18T00:00:00Z',
      'central', 'synthetic-token', 1
    )
  `);
  const reportDatabase = sqliteReportDatabase(sqlite);
  const processor = createArchivedReportProcessor({
    archive: archiveWith(JSON.stringify(tlsRptPayload())),
    reports: reportDatabase,
    triage: {
      run: () => Promise.resolve({ changes: 0 }),
      all: () => Promise.resolve([]),
      first: () => Promise.resolve(null),
    },
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/synthetic.json",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "",
      envelopeTo: "",
      messageId: null,
      receivedAt: "2026-08-18T01:00:00.000Z",
      rawSize: 1_024,
      sha256: "a".repeat(64),
    },
    1,
  );

  expect(
    sqlite.prepare("SELECT COUNT(*) AS count FROM report WHERE report_type = 'tlsrpt'").get(),
  ).toEqual({ count: 1 });
  expect(sqlite.prepare("SELECT COUNT(*) AS count FROM tlsrpt_policy").get()).toEqual({ count: 1 });
  expect(sqlite.prepare("SELECT COUNT(*) AS count FROM tlsrpt_failure").get()).toEqual({
    count: 1,
  });

  const analytics = await createD1TlsRptAnalyticsRepository(
    sqliteTenantDatabase(sqlite),
  ).getDomainAnalytics("default", {
    policyDomain: "example.invalid",
    receivedSince: "2026-08-01T00:00:00.000Z",
  });
  const markup = renderToStaticMarkup(createElement(TlsRptAnalyticsView, { analytics }));

  expect(analytics.totals).toEqual({
    successfulSessions: 12,
    failedSessions: 3,
  });
  expect(analytics.failureTypes[0]?.resultType).toBe("certificate-expired");
  expect(markup).toContain("Reported TLS delivery");
  expect(markup).toContain("Receiver Alpha");
  expect(markup).toContain("mx-a.invalid");
});

it("re-verifies and stores a TLS-RPT JSON attachment delivered by email", async () => {
  const sqlite = migratedDatabase();
  onTestFinished(() => {
    sqlite.close();
  });
  sqlite.exec(`
    INSERT INTO monitored_domain (
      tenant_id, domain, added_at, ingest_mode, report_token, is_active
    ) VALUES (
      'default', 'example.invalid', '2026-08-18T00:00:00Z',
      'central', 'synthetic-token', 1
    )
  `);
  const json = JSON.stringify({
    ...tlsRptPayload(),
    "report-id": "synthetic-tlsrpt-email-001",
  });
  const mime = [
    "From: sender@example.invalid",
    "To: reports@example.invalid",
    'Content-Type: multipart/mixed; boundary="tls-boundary"',
    "",
    "--tls-boundary",
    "Content-Type: application/tlsrpt+json",
    'Content-Disposition: attachment; filename="tls-report.json"',
    "",
    json,
    "--tls-boundary--",
    "",
  ].join("\r\n");
  const processor = createArchivedReportProcessor({
    archive: archiveWith(mime),
    reports: sqliteReportDatabase(sqlite),
    triage: {
      run: () => Promise.resolve({ changes: 0 }),
      all: () => Promise.resolve([]),
      first: () => Promise.resolve(null),
    },
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/synthetic.eml",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "sender@example.invalid",
      envelopeTo: "reports@example.invalid",
      messageId: null,
      receivedAt: "2026-08-18T01:00:00.000Z",
      rawSize: mime.length,
      sha256: "b".repeat(64),
    },
    1,
  );

  expect(
    sqlite.prepare("SELECT COUNT(*) AS count FROM report WHERE report_type = 'tlsrpt'").get(),
  ).toEqual({ count: 1 });
});

it("stores TLS-RPT reports for different policy domains even when reporter, report ID, and period match", async () => {
  const sqlite = migratedDatabase();
  onTestFinished(() => {
    sqlite.close();
  });
  sqlite.exec(`
    INSERT INTO monitored_domain (
      tenant_id, domain, added_at, ingest_mode, report_token, is_active
    ) VALUES
      ('default', 'alpha.example.invalid', '2026-08-18T00:00:00Z', 'central', 'token-alpha', 1),
      ('default', 'beta.example.invalid', '2026-08-18T00:00:00Z', 'central', 'token-beta', 1)
  `);
  const payloadAlpha = {
    ...tlsRptPayload(),
    "report-id": "shared-report-id-cross-domain",
    policies: [
      {
        ...tlsRptPayload().policies[0],
        policy: {
          ...tlsRptPayload().policies[0].policy,
          "policy-domain": "alpha.example.invalid",
        },
        summary: {
          "total-successful-session-count": 10,
          "total-failure-session-count": 1,
        },
        "failure-details": [
          {
            ...tlsRptPayload().policies[0]["failure-details"][0],
            "failed-session-count": 1,
          },
        ],
      },
    ],
  };
  const payloadBeta = {
    ...tlsRptPayload(),
    "report-id": "shared-report-id-cross-domain",
    policies: [
      {
        ...tlsRptPayload().policies[0],
        policy: {
          ...tlsRptPayload().policies[0].policy,
          "policy-domain": "beta.example.invalid",
        },
        summary: {
          "total-successful-session-count": 20,
          "total-failure-session-count": 4,
        },
        "failure-details": [
          {
            ...tlsRptPayload().policies[0]["failure-details"][0],
            "failed-session-count": 4,
          },
        ],
      },
    ],
  };
  const archive = new Map<string, string>([
    ["raw/tlsrpt/2026-08-18/alpha.json", JSON.stringify(payloadAlpha)],
    ["raw/tlsrpt/2026-08-18/beta.json", JSON.stringify(payloadBeta)],
  ]);
  const processor = createArchivedReportProcessor({
    archive: archiveFromMap(archive),
    reports: sqliteReportDatabase(sqlite),
    triage: {
      run: () => Promise.resolve({ changes: 0 }),
      all: () => Promise.resolve([]),
      first: () => Promise.resolve(null),
    },
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
  });

  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/alpha.json",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "",
      envelopeTo: "",
      messageId: null,
      receivedAt: "2026-08-18T01:00:00.000Z",
      rawSize: 512,
      sha256: "1".repeat(64),
    },
    1,
  );
  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/beta.json",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "",
      envelopeTo: "",
      messageId: null,
      receivedAt: "2026-08-18T01:01:00.000Z",
      rawSize: 512,
      sha256: "2".repeat(64),
    },
    1,
  );

  expect(
    sqlite.prepare("SELECT COUNT(*) AS count FROM report WHERE report_type = 'tlsrpt'").get(),
  ).toEqual({ count: 2 });
  expect(
    sqlite
      .prepare(
        "SELECT COUNT(*) AS count FROM report_warning WHERE code = 'conflicting-report-identity'",
      )
      .get(),
  ).toEqual({ count: 0 });

  const analyticsRepo = createD1TlsRptAnalyticsRepository(sqliteTenantDatabase(sqlite));
  const alphaAnalytics = await analyticsRepo.getDomainAnalytics("default", {
    policyDomain: "alpha.example.invalid",
    receivedSince: "2026-08-01T00:00:00.000Z",
  });
  const betaAnalytics = await analyticsRepo.getDomainAnalytics("default", {
    policyDomain: "beta.example.invalid",
    receivedSince: "2026-08-01T00:00:00.000Z",
  });
  expect(alphaAnalytics.totals).toEqual({ successfulSessions: 10, failedSessions: 1 });
  expect(betaAnalytics.totals).toEqual({ successfulSessions: 20, failedSessions: 4 });
});

it("deduplicates exact TLS-RPT retransmissions while retaining conflicting payloads with a conflict warning", async () => {
  const sqlite = migratedDatabase();
  onTestFinished(() => {
    sqlite.close();
  });
  sqlite.exec(`
    INSERT INTO monitored_domain (
      tenant_id, domain, added_at, ingest_mode, report_token, is_active
    ) VALUES (
      'default', 'example.invalid', '2026-08-18T00:00:00Z',
      'central', 'synthetic-token', 1
    )
  `);
  const firstPayload = {
    ...tlsRptPayload(),
    "organization-name": "Receiver First",
    "report-id": "shared-report-id-conflict",
    policies: [
      {
        ...tlsRptPayload().policies[0],
        summary: {
          "total-successful-session-count": 7,
          "total-failure-session-count": 0,
        },
        "failure-details": [],
      },
    ],
  };
  const secondPayload = {
    ...tlsRptPayload(),
    "organization-name": "Receiver Second",
    "report-id": "shared-report-id-conflict",
    policies: [
      {
        ...tlsRptPayload().policies[0],
        summary: {
          "total-successful-session-count": 5,
          "total-failure-session-count": 2,
        },
        "failure-details": [
          {
            ...tlsRptPayload().policies[0]["failure-details"][0],
            "failed-session-count": 2,
          },
        ],
      },
    ],
  };
  const archive = new Map<string, string>([
    ["raw/tlsrpt/2026-08-18/first.json", JSON.stringify(firstPayload)],
    ["raw/tlsrpt/2026-08-18/first-retransmit.json", JSON.stringify(firstPayload)],
    ["raw/tlsrpt/2026-08-18/second.json", JSON.stringify(secondPayload)],
    ["raw/tlsrpt/2026-08-18/second-retransmit.json", JSON.stringify(secondPayload)],
  ]);
  const dedupedKeys: string[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveFromMap(archive),
    reports: sqliteReportDatabase(sqlite),
    triage: {
      run: () => Promise.resolve({ changes: 0 }),
      all: () => Promise.resolve([]),
      first: () => Promise.resolve(null),
    },
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    telemetry: {
      parsed: () => Promise.resolve(),
      deduped: (message) => {
        dedupedKeys.push(message.r2Key);
        return Promise.resolve();
      },
      unknown: () => Promise.resolve(),
      failed: () => Promise.resolve(),
    },
  });

  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/first.json",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "",
      envelopeTo: "",
      messageId: null,
      receivedAt: "2026-08-18T01:00:00.000Z",
      rawSize: 512,
      sha256: "3".repeat(64),
    },
    1,
  );
  // Exact retransmission of the first payload is deduplicated.
  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/first-retransmit.json",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "",
      envelopeTo: "",
      messageId: null,
      receivedAt: "2026-08-18T01:01:00.000Z",
      rawSize: 512,
      sha256: "3".repeat(64),
    },
    1,
  );
  // Same identity with different content digest is retained with a conflict warning.
  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/second.json",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "",
      envelopeTo: "",
      messageId: null,
      receivedAt: "2026-08-18T01:02:00.000Z",
      rawSize: 640,
      sha256: "4".repeat(64),
    },
    1,
  );
  // Exact retransmission of the conflicting second payload is deduplicated.
  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/second-retransmit.json",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "",
      envelopeTo: "",
      messageId: null,
      receivedAt: "2026-08-18T01:03:00.000Z",
      rawSize: 640,
      sha256: "4".repeat(64),
    },
    1,
  );

  expect(
    sqlite.prepare("SELECT COUNT(*) AS count FROM report WHERE report_type = 'tlsrpt'").get(),
  ).toEqual({ count: 2 });
  expect(dedupedKeys).toEqual([
    "raw/tlsrpt/2026-08-18/first-retransmit.json",
    "raw/tlsrpt/2026-08-18/second-retransmit.json",
  ]);
  const conflictWarnings = sqlite
    .prepare(
      `SELECT r.r2_key, w.code, w.path
       FROM report_warning AS w
       INNER JOIN report AS r ON r.tenant_id = w.tenant_id AND r.id = w.report_id
       WHERE w.code = 'conflicting-report-identity'`,
    )
    .all();
  expect(conflictWarnings).toEqual([
    {
      r2_key: "raw/tlsrpt/2026-08-18/second.json",
      code: "conflicting-report-identity",
      path: "/report-id",
    },
  ]);

  const analytics = await createD1TlsRptAnalyticsRepository(
    sqliteTenantDatabase(sqlite),
  ).getDomainAnalytics("default", {
    policyDomain: "example.invalid",
    receivedSince: "2026-08-01T00:00:00.000Z",
  });
  expect(analytics.totals).toEqual({ successfulSessions: 12, failedSessions: 2 });
  expect(analytics.reporters.map((row) => row.reporter).sort()).toEqual([
    "Receiver First",
    "Receiver Second",
  ]);
});

it("keeps HTTPS and email TLS-RPT deliveries distinct and deduplicates normalized email provenance", async () => {
  const sqlite = migratedDatabase();
  onTestFinished(() => {
    sqlite.close();
  });
  sqlite.exec(`
    INSERT INTO monitored_domain (
      tenant_id, domain, added_at, ingest_mode, report_token, is_active
    ) VALUES (
      'default', 'example.invalid', '2026-08-18T00:00:00Z',
      'central', 'synthetic-token', 1
    )
  `);
  const payload = {
    ...tlsRptPayload(),
    "report-id": "shared-report-id-provenance",
  };
  const json = JSON.stringify(payload);
  const mime = [
    "From: sender@reporter.example.invalid",
    "To: reports@example.invalid",
    'Content-Type: multipart/mixed; boundary="tls-provenance"',
    "",
    "--tls-provenance",
    "Content-Type: application/tlsrpt+json",
    'Content-Disposition: attachment; filename="tls-report.json"',
    "",
    json,
    "--tls-provenance--",
    "",
  ].join("\r\n");
  const archive = new Map<string, string>([
    ["raw/tlsrpt/2026-08-18/http.json", json],
    ["raw/tlsrpt/2026-08-18/email.eml", mime],
    ["raw/tlsrpt/2026-08-18/email-retransmit.eml", mime],
  ]);
  const dedupedKeys: string[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveFromMap(archive),
    reports: sqliteReportDatabase(sqlite),
    triage: {
      run: () => Promise.resolve({ changes: 0 }),
      all: () => Promise.resolve([]),
      first: () => Promise.resolve(null),
    },
    analytics: { writeDataPoint: () => undefined },
    rollupBudgetFactory: () => ({ remaining: 250 }),
    maxDecompressedBytes: 1024 * 1024,
    telemetry: {
      parsed: () => Promise.resolve(),
      deduped: (message) => {
        dedupedKeys.push(message.r2Key);
        return Promise.resolve();
      },
      unknown: () => Promise.resolve(),
      failed: () => Promise.resolve(),
    },
  });

  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/http.json",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "",
      envelopeTo: "",
      messageId: null,
      receivedAt: "2026-08-18T01:00:00.000Z",
      rawSize: json.length,
      sha256: "5".repeat(64),
    },
    1,
  );
  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/email.eml",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "Sender@Reporter.Example.Invalid",
      envelopeTo: "reports@example.invalid",
      messageId: null,
      receivedAt: "2026-08-18T01:01:00.000Z",
      rawSize: mime.length,
      sha256: "6".repeat(64),
    },
    1,
  );
  // Retransmission of the email delivery with angle-bracketed sender matches normalized provenance.
  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/email-retransmit.eml",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "<sender@reporter.example.invalid>",
      envelopeTo: "reports@example.invalid",
      messageId: null,
      receivedAt: "2026-08-18T01:02:00.000Z",
      rawSize: mime.length,
      sha256: "6".repeat(64),
    },
    1,
  );

  expect(
    sqlite.prepare("SELECT COUNT(*) AS count FROM report WHERE report_type = 'tlsrpt'").get(),
  ).toEqual({ count: 2 });
  expect(dedupedKeys).toEqual(["raw/tlsrpt/2026-08-18/email-retransmit.eml"]);
  expect(
    sqlite
      .prepare(
        "SELECT authenticity_envelope_from FROM report WHERE report_type = 'tlsrpt' ORDER BY r2_key",
      )
      .all(),
  ).toEqual([
    { authenticity_envelope_from: "sender@reporter.example.invalid" },
    { authenticity_envelope_from: "" },
  ]);
});

function archiveFromMap(entries: ReadonlyMap<string, string>) {
  return {
    get(key: string): Promise<{ body: ReadableStream<Uint8Array> } | null> {
      const source = entries.get(key);
      if (source === undefined) return Promise.resolve(null);
      const bytes = new TextEncoder().encode(source);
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

function sqliteReportDatabase(sqlite: DatabaseSync): ReportDatabase {
  return {
    first<T>(command: SqlCommand): Promise<T | null> {
      const row = sqlite.prepare(command.sql).get(...sqliteBindings(command.params));
      return Promise.resolve((row ?? null) as T | null);
    },
    batch(commands: readonly SqlCommand[]): Promise<void> {
      sqlite.exec("BEGIN");
      try {
        for (const command of commands) {
          sqlite.prepare(command.sql).run(...sqliteBindings(command.params));
        }
        sqlite.exec("COMMIT");
      } catch (error: unknown) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      return Promise.resolve();
    },
  };
}

function sqliteTenantDatabase(sqlite: DatabaseSync): TenantDatabase {
  return {
    prepare(sql) {
      let bindings: readonly unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          return Promise.resolve(sqlite.prepare(sql).get(...sqliteBindings(bindings)) ?? null);
        },
        all() {
          return Promise.resolve({
            results: sqlite.prepare(sql).all(...sqliteBindings(bindings)),
          });
        },
        run() {
          return Promise.resolve(sqlite.prepare(sql).run(...sqliteBindings(bindings)));
        },
      };
      return statement;
    },
  };
}

function sqliteBindings(values: readonly unknown[]): (string | number | bigint | null)[] {
  return values.map((value) => {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint"
    ) {
      return value;
    }
    throw new Error("test database received a non-SQL binding");
  });
}

function archiveWith(source: string) {
  return {
    get(): Promise<{ body: ReadableStream<Uint8Array> }> {
      const bytes = new TextEncoder().encode(source);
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

function tlsRptPayload() {
  return {
    "organization-name": "Receiver Alpha",
    "date-range": {
      "start-datetime": "2026-08-17T00:00:00Z",
      "end-datetime": "2026-08-17T23:59:59Z",
    },
    "contact-info": "reports@reporter.example.invalid",
    "report-id": "synthetic-tlsrpt-reachable-001",
    policies: [
      {
        policy: {
          "policy-type": "sts",
          "policy-string": ["version: STSv1", "mode: testing"],
          "policy-domain": "example.invalid",
          "mx-host": "mx-a.invalid",
        },
        summary: {
          "total-successful-session-count": 12,
          "total-failure-session-count": 3,
        },
        "failure-details": [
          {
            "result-type": "certificate-expired",
            "sending-mta-ip": "192.0.2.1",
            "receiving-mx-hostname": "mx-a.invalid",
            "receiving-ip": "198.51.100.1",
            "failed-session-count": 3,
          },
        ],
      },
    ],
  };
}
