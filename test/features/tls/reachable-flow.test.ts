import type { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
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
  const payloadAlpha = tlsRptPayload({
    reportId: "shared-report-id-cross-domain",
    policyDomain: "alpha.example.invalid",
    successfulSessions: 10,
    failedSessions: 1,
  });
  const payloadBeta = tlsRptPayload({
    reportId: "shared-report-id-cross-domain",
    policyDomain: "beta.example.invalid",
    successfulSessions: 20,
    failedSessions: 4,
  });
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
  const firstPayload = tlsRptPayload({
    organizationName: "Receiver First",
    reportId: "shared-report-id-conflict",
    successfulSessions: 7,
    failedSessions: 0,
  });
  const secondPayload = tlsRptPayload({
    organizationName: "Receiver Second",
    reportId: "shared-report-id-conflict",
    successfulSessions: 5,
    failedSessions: 2,
  });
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

  expect(
    sqlite
      .prepare(
        "SELECT r2_key, sha256, content_sha256 FROM report WHERE report_type = 'tlsrpt' ORDER BY r2_key",
      )
      .all(),
  ).toEqual([
    {
      r2_key: "raw/tlsrpt/2026-08-18/first.json",
      sha256: "3".repeat(64),
      content_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
    },
    {
      r2_key: "raw/tlsrpt/2026-08-18/second.json",
      sha256: "4".repeat(64),
      content_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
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

it("deduplicates unchanged TLS-RPT reports resent with different gzip timestamps or email headers without inflating analytics", async () => {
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
  const json = JSON.stringify(
    tlsRptPayload({
      reportId: "shared-report-id-wrapper-change",
      successfulSessions: 12,
      failedSessions: 3,
    }),
  );
  // Two gzip containers with different mtime header bytes (bytes 4..7) but identical JSON payload.
  const gzipFirst = new Uint8Array(gzipSync(new TextEncoder().encode(json)));
  const gzipSecond = new Uint8Array(gzipFirst);
  gzipFirst[4] = 0x10;
  gzipSecond[4] = 0x20;
  // Two email deliveries of the same report with different outer MIME/RFC 5322 headers.
  const emailJson = JSON.stringify(
    tlsRptPayload({
      reportId: "shared-report-id-email-wrapper",
      successfulSessions: 8,
      failedSessions: 1,
    }),
  );
  const emailFirst = new TextEncoder().encode(
    [
      "From: sender@reporter.example.invalid",
      "To: reports@example.invalid",
      "Date: Tue, 18 Aug 2026 01:00:00 +0000",
      "Message-ID: <first@reporter.example.invalid>",
      'Content-Type: multipart/mixed; boundary="b1"',
      "",
      "--b1",
      "Content-Type: application/tlsrpt+json",
      'Content-Disposition: attachment; filename="tls.json"',
      "",
      emailJson,
      "--b1--",
      "",
    ].join("\r\n"),
  );
  const emailSecond = new TextEncoder().encode(
    [
      "From: sender@reporter.example.invalid",
      "To: reports@example.invalid",
      "Date: Tue, 18 Aug 2026 02:00:00 +0000",
      "Message-ID: <resent@reporter.example.invalid>",
      'Content-Type: multipart/mixed; boundary="b2"',
      "",
      "--b2",
      "Content-Type: application/tlsrpt+json",
      'Content-Disposition: attachment; filename="tls.json"',
      "",
      emailJson,
      "--b2--",
      "",
    ].join("\r\n"),
  );

  const archive = new Map<string, Uint8Array>([
    ["raw/tlsrpt/2026-08-18/gzip-1.gz", gzipFirst],
    ["raw/tlsrpt/2026-08-18/gzip-2.gz", gzipSecond],
    ["raw/tlsrpt/2026-08-18/email-1.eml", emailFirst],
    ["raw/tlsrpt/2026-08-18/email-2.eml", emailSecond],
  ]);
  const dedupedKeys: string[] = [];
  const processor = createArchivedReportProcessor({
    archive: archiveFromBytesMap(archive),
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
      r2Key: "raw/tlsrpt/2026-08-18/gzip-1.gz",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "",
      envelopeTo: "",
      messageId: null,
      receivedAt: "2026-08-18T01:00:00.000Z",
      rawSize: gzipFirst.byteLength,
      sha256: await sha256Hex(gzipFirst),
    },
    1,
  );
  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/gzip-2.gz",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "",
      envelopeTo: "",
      messageId: null,
      receivedAt: "2026-08-18T01:05:00.000Z",
      rawSize: gzipSecond.byteLength,
      sha256: await sha256Hex(gzipSecond),
    },
    1,
  );
  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/email-1.eml",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "sender@reporter.example.invalid",
      envelopeTo: "reports@example.invalid",
      messageId: null,
      receivedAt: "2026-08-18T01:10:00.000Z",
      rawSize: emailFirst.byteLength,
      sha256: await sha256Hex(emailFirst),
    },
    1,
  );
  await processor.process(
    {
      tenantId: "default",
      r2Key: "raw/tlsrpt/2026-08-18/email-2.eml",
      reportTypeHint: "tlsrpt",
      envelopeFrom: "sender@reporter.example.invalid",
      envelopeTo: "reports@example.invalid",
      messageId: null,
      receivedAt: "2026-08-18T01:15:00.000Z",
      rawSize: emailSecond.byteLength,
      sha256: await sha256Hex(emailSecond),
    },
    1,
  );

  expect(
    sqlite.prepare("SELECT COUNT(*) AS count FROM report WHERE report_type = 'tlsrpt'").get(),
  ).toEqual({ count: 2 });
  expect(dedupedKeys).toEqual([
    "raw/tlsrpt/2026-08-18/gzip-2.gz",
    "raw/tlsrpt/2026-08-18/email-2.eml",
  ]);
  expect(
    sqlite
      .prepare(
        "SELECT COUNT(*) AS count FROM report_warning WHERE code = 'conflicting-report-identity'",
      )
      .get(),
  ).toEqual({ count: 0 });
  expect(
    sqlite
      .prepare("SELECT r2_key, sha256 FROM report WHERE report_type = 'tlsrpt' ORDER BY r2_key")
      .all(),
  ).toEqual([
    {
      r2_key: "raw/tlsrpt/2026-08-18/email-1.eml",
      sha256: await sha256Hex(emailFirst),
    },
    {
      r2_key: "raw/tlsrpt/2026-08-18/gzip-1.gz",
      sha256: await sha256Hex(gzipFirst),
    },
  ]);

  const analytics = await createD1TlsRptAnalyticsRepository(
    sqliteTenantDatabase(sqlite),
  ).getDomainAnalytics("default", {
    policyDomain: "example.invalid",
    receivedSince: "2026-08-01T00:00:00.000Z",
  });
  expect(analytics.totals).toEqual({ successfulSessions: 20, failedSessions: 4 });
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

function archiveFromBytesMap(entries: ReadonlyMap<string, Uint8Array>) {
  return {
    get(key: string): Promise<{ body: ReadableStream<Uint8Array> } | null> {
      const bytes = entries.get(key);
      if (bytes === undefined) return Promise.resolve(null);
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

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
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

function tlsRptPayload(
  options: {
    readonly organizationName?: string;
    readonly reportId?: string;
    readonly policyDomain?: string;
    readonly successfulSessions?: number;
    readonly failedSessions?: number;
  } = {},
) {
  const failedSessions = options.failedSessions ?? 3;
  return {
    "organization-name": options.organizationName ?? "Receiver Alpha",
    "date-range": {
      "start-datetime": "2026-08-17T00:00:00Z",
      "end-datetime": "2026-08-17T23:59:59Z",
    },
    "contact-info": "reports@reporter.example.invalid",
    "report-id": options.reportId ?? "synthetic-tlsrpt-reachable-001",
    policies: [
      {
        policy: {
          "policy-type": "sts",
          "policy-string": ["version: STSv1", "mode: testing"],
          "policy-domain": options.policyDomain ?? "example.invalid",
          "mx-host": "mx-a.invalid",
        },
        summary: {
          "total-successful-session-count": options.successfulSessions ?? 12,
          "total-failure-session-count": failedSessions,
        },
        "failure-details":
          failedSessions > 0
            ? [
                {
                  "result-type": "certificate-expired",
                  "sending-mta-ip": "192.0.2.1",
                  "receiving-mx-hostname": "mx-a.invalid",
                  "receiving-ip": "198.51.100.1",
                  "failed-session-count": failedSessions,
                },
              ]
            : [],
      },
    ],
  };
}
