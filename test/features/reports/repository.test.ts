import { describe, expect, it } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1ReportsFeatureRepository } from "../../../src/features/reports/repository";

interface CapturedQuery {
  readonly sql: string;
  readonly bindings: readonly unknown[];
}

function database(
  resultSets: readonly (readonly Record<string, unknown>[])[],
  captures: CapturedQuery[],
): TenantDatabase {
  let queryIndex = 0;
  return {
    prepare(sql) {
      let bindings: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          captures.push({ sql, bindings });
          const rows = resultSets[queryIndex++] ?? [];
          return Promise.resolve(rows[0] ?? null);
        },
        all() {
          captures.push({ sql, bindings });
          const rows = resultSets[queryIndex++] ?? [];
          return Promise.resolve({ results: [...rows] });
        },
        run() {
          captures.push({ sql, bindings });
          queryIndex += 1;
          return Promise.resolve({});
        },
      };
      return statement;
    },
  };
}

describe("reports feature repository", () => {
  it("distinguishes expired parsed rows from reports that were never received", async () => {
    const expired = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              availability: "retention-expired",
            },
          ],
        ],
        [],
      ),
    );
    const neverReceived = createD1ReportsFeatureRepository(
      database([[{ tenant_id: "tenant-a", availability: "never-received" }]], []),
    );

    await expect(expired.getEvidenceAvailability("tenant-a", "example.invalid")).resolves.toBe(
      "retention-expired",
    );
    await expect(
      neverReceived.getEvidenceAvailability("tenant-a", "example.invalid"),
    ).resolves.toBe("never-received");
  });

  it("lists tenant-scoped failure reports with a same-source aggregate correlation", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              report_id: 77,
              received_at: "2026-08-18T01:00:00.000Z",
              feedback_type: "auth-failure",
              auth_failure: '["dmarc"]',
              identity_alignment: null,
              delivery_result: "reject",
              reported_domain: "example.invalid",
              source_ip: "192.0.2.8",
              arrival_date: null,
              original_envelope_id: "synthetic-envelope",
              original_mail_from_domain: "sender.example.invalid",
              original_rcpt_to_domain: "recipient.example.invalid",
              dkim_domain: null,
              dkim_selector: null,
              dkim_identity_domain: null,
              spf_dns: null,
              schema_generation: "rfc9991",
              aggregate_report_id: 41,
              aggregate_message_count: 12,
            },
          ],
        ],
        captures,
      ),
    );

    const reports = await repository.listFailureReports("tenant-a", "example.invalid", 10);

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      id: 77,
      authFailure: ["dmarc"],
      originalMailFromDomain: "sender.example.invalid",
      originalMailFrom: { state: "redacted" },
      messageBody: { state: "redacted" },
      aggregateCorrelation: {
        state: "matched",
        reportId: 41,
        sourceIp: "192.0.2.8",
        messageCount: 12,
      },
    });
    expect(captures[0]?.bindings).toEqual(["tenant-a", "example.invalid", 10]);
    const capturedSql = captures[0]?.sql ?? "";
    expect(capturedSql).toContain("dmarc_failure_report");
    expect(capturedSql).toContain("dmarc_row");
    expect(capturedSql).toContain("WHERE f.tenant_id = ?");
    expect(capturedSql).toContain("AND lower(COALESCE(f.reported_domain, r.policy_domain)) = ?");
    expect(JSON.stringify(reports)).not.toContain("@");
  });

  it("returns an explicit not-found correlation when no aggregate source matches", async () => {
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              report_id: 78,
              received_at: "2026-08-18T02:00:00.000Z",
              feedback_type: "auth-failure",
              auth_failure: "[]",
              identity_alignment: null,
              delivery_result: null,
              reported_domain: "example.invalid",
              source_ip: null,
              arrival_date: null,
              original_envelope_id: null,
              original_mail_from_domain: null,
              original_rcpt_to_domain: null,
              dkim_domain: null,
              dkim_selector: null,
              dkim_identity_domain: null,
              spf_dns: null,
              schema_generation: "rfc9991",
              aggregate_report_id: null,
              aggregate_message_count: null,
            },
          ],
        ],
        [],
      ),
    );

    await expect(repository.listFailureReports("tenant-a", "example.invalid", 10)).resolves.toEqual(
      [
        expect.objectContaining({
          authFailure: [],
          aggregateCorrelation: {
            state: "not-found",
            detail: "No aggregate report matched this source and domain.",
          },
        }),
      ],
    );
  });

  it("counts failure reports per tenant and policy domain without reading payloads", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database([[{ tenant_id: "tenant-a", failure_count: 3 }]], captures),
    );

    await expect(repository.countFailureReports("tenant-a", "Example.INVALID")).resolves.toBe(3);
    expect(captures[0]?.bindings).toEqual(["tenant-a", "example.invalid"]);
    expect(captures[0]?.sql).toContain("COUNT(*) AS failure_count");
    expect(captures[0]?.sql).toContain("WHERE f.tenant_id = ?1");

    const crossTenant = createD1ReportsFeatureRepository(
      database([[{ tenant_id: "tenant-b", failure_count: 1 }]], []),
    );
    await expect(crossTenant.countFailureReports("tenant-a", "example.invalid")).rejects.toThrow(
      "Failure report count query crossed its tenant boundary",
    );
  });

  it("loads one redacted failure-report detail through a tenant-first lookup", async () => {
    const captures: CapturedQuery[] = [];
    const row = {
      tenant_id: "tenant-a",
      report_id: 79,
      received_at: "2026-08-18T03:00:00.000Z",
      feedback_type: "auth-failure",
      auth_failure: '["dmarc"]',
      identity_alignment: "dkim",
      delivery_result: null,
      reported_domain: "example.invalid",
      source_ip: "192.0.2.9",
      arrival_date: null,
      original_envelope_id: null,
      original_mail_from_domain: "sender.example.invalid",
      original_rcpt_to_domain: null,
      dkim_domain: null,
      dkim_selector: null,
      dkim_identity_domain: null,
      spf_dns: null,
      schema_generation: "rfc9991",
      aggregate_report_id: null,
      aggregate_message_count: null,
    };
    const repository = createD1ReportsFeatureRepository(database([[row]], captures));

    await expect(repository.findFailureReport("tenant-a", 79)).resolves.toMatchObject({
      id: 79,
      originalMailFrom: {
        state: "redacted",
        retainedValue: "sender.example.invalid",
      },
      subject: { state: "redacted" },
    });
    expect(captures[0]?.bindings).toEqual(["tenant-a", 79, 1]);
    expect(captures[0]?.sql).toContain("WHERE f.tenant_id = ? AND f.report_id = ?");
  });

  it("returns a bounded, count-weighted source ranking with a long tail", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              source_ip: "192.0.2.10",
              provider_name: "Example sender",
              total_messages: 70,
              pass_messages: 63,
              fail_messages: 7,
              unknown_messages: 0,
              source_rank: 1,
              source_count: 4,
              tail_messages: 10,
              tail_pass_messages: 5,
              tail_fail_messages: 5,
              tail_unknown_messages: 0,
            },
            {
              tenant_id: "tenant-a",
              source_ip: "192.0.2.20",
              provider_name: null,
              total_messages: 20,
              pass_messages: 12,
              fail_messages: 8,
              unknown_messages: 0,
              source_rank: 2,
              source_count: 4,
              tail_messages: 10,
              tail_pass_messages: 5,
              tail_fail_messages: 5,
              tail_unknown_messages: 0,
            },
          ],
        ],
        captures,
      ),
    );

    await expect(repository.getSourceVolume("tenant-a", "example.invalid", 2)).resolves.toEqual({
      rows: [
        {
          sourceIp: "192.0.2.10",
          providerName: "Example sender",
          totalMessages: 70,
          passMessages: 63,
          failMessages: 7,
          unknownMessages: 0,
          alignedPassRate: 90,
          sourceHref: null,
        },
        {
          sourceIp: "192.0.2.20",
          providerName: null,
          totalMessages: 20,
          passMessages: 12,
          failMessages: 8,
          unknownMessages: 0,
          alignedPassRate: 60,
          sourceHref: null,
        },
      ],
      longTail: {
        sourceCount: 2,
        totalMessages: 10,
        passMessages: 5,
        failMessages: 5,
        unknownMessages: 0,
      },
    });
    expect(captures[0]?.bindings).toEqual(["tenant-a", "example.invalid", 2]);
    expect(captures[0]?.sql).toMatch(/TOTAL\(count\).* AS total_messages/u);
  });

  it("returns unknown source volume outside the pass and fail denominator", async () => {
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              source_ip: "192.0.2.30",
              provider_name: null,
              total_messages: 10,
              pass_messages: 4,
              fail_messages: 0,
              unknown_messages: 6,
              source_rank: 1,
              source_count: 1,
              tail_messages: 0,
              tail_pass_messages: 0,
              tail_fail_messages: 0,
              tail_unknown_messages: 0,
            },
          ],
        ],
        [],
      ),
    );

    await expect(
      repository.getSourceVolume("tenant-a", "example.invalid", 1),
    ).resolves.toMatchObject({
      rows: [
        {
          totalMessages: 10,
          passMessages: 4,
          failMessages: 0,
          unknownMessages: 6,
          alignedPassRate: 100,
        },
      ],
    });
  });

  it("loads raw and evaluated authentication side by side without a cartesian join", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              id: 41,
              source_ip: "192.0.2.10",
              count: 9,
              header_from: "example.invalid",
              dkim_evaluated: "fail",
              spf_evaluated: "pass",
            },
          ],
          [
            {
              tenant_id: "tenant-a",
              dmarc_row_id: 41,
              domain: "signing.example.invalid",
              selector: "selector",
              result: "pass",
              human_result: null,
            },
          ],
          [
            {
              tenant_id: "tenant-a",
              dmarc_row_id: 41,
              domain: "example.invalid",
              scope: "mfrom",
              result: "pass",
            },
          ],
        ],
        captures,
      ),
    );

    const rows = await repository.listAlignmentObservations("tenant-a", "example.invalid", 10);

    expect(rows[0]).toMatchObject({
      id: 41,
      dkimEvaluated: "fail",
      spfEvaluated: "pass",
      rawDkim: [{ result: "pass" }],
      rawSpf: [{ result: "pass" }],
    });
    expect(captures).toHaveLength(3);
    expect(captures.every(({ bindings }) => bindings[0] === "tenant-a")).toBe(true);
  });

  it("marks retained report evidence and expired raw bytes independently", async () => {
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              id: 12,
              report_type: "dmarc-aggregate",
              reporter_org: "Example receiver",
              policy_domain: "example.invalid",
              period_start: 1_787_011_200,
              period_end: 1_787_097_600,
              received_at: "2026-08-18T00:00:00.000Z",
              record_count: 2,
              r2_key: "raw/dmarc-aggregate/2026-08-18/synthetic.xml",
              raw_deleted_at: "2026-08-24T00:00:00.000Z",
              schema_generation: "rfc9990",
              raw_size: null,
              sha256: null,
              authenticity_envelope_from: null,
              authenticity_spf_aligned: null,
              authenticity_dkim_aligned: null,
              authenticity_assessed_at: null,
              authenticity_detail: null,
            },
          ],
          [],
        ],
        [],
      ),
    );

    const [report] = await repository.listReportBrowserItems("tenant-a", {
      policyDomain: "example.invalid",
      limit: 25,
    });

    expect(report?.warnings.state).toBe("unavailable");
    expect(report?.authenticity.state).toBe("unknown");
    expect(report?.archive.state).toBe("retention-expired");
    expect(report?.archive.downloadHref).toBeNull();
    expect(report?.archive.objectKey).toBeNull();
    expect(report?.archive.detail).toBe("Retention expired for this window");
  });

  it("renders persisted warnings and receipt-time authenticity without recomputing them", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              id: 12,
              report_type: "dmarc-aggregate",
              reporter_org: "Example receiver",
              policy_domain: "example.invalid",
              period_start: 1_787_011_200,
              period_end: 1_787_097_600,
              received_at: "2026-08-18T00:00:00.000Z",
              record_count: 2,
              r2_key: "raw/dmarc-aggregate/2026-08-18/synthetic.xml",
              schema_generation: "rfc9990",
              raw_size: 321,
              sha256: "a".repeat(64),
              authenticity_envelope_from: "receiver@example.invalid",
              authenticity_spf_aligned: 1,
              authenticity_dkim_aligned: null,
              authenticity_assessed_at: "2026-08-18T00:00:01.000Z",
              authenticity_detail: "SPF aligned at receipt.",
            },
          ],
          [
            {
              tenant_id: "tenant-a",
              report_id: 12,
              warning_index: 0,
              code: "unknown-enum",
              path: "feedback.record[0]",
              message: "An unknown value was retained.",
            },
          ],
        ],
        captures,
      ),
    );

    const [report] = await repository.listReportBrowserItems("tenant-a", {
      policyDomain: "example.invalid",
      limit: 25,
    });

    expect(report).toMatchObject({
      warnings: {
        state: "recorded",
        items: [{ code: "unknown-enum", path: "feedback.record[0]" }],
      },
      authenticity: {
        state: "unknown",
        label: "Observed at receipt",
        detail: "SPF aligned at receipt.",
      },
      archive: {
        state: "available",
        downloadHref: "/api/v1/reports/12/raw",
      },
    });
    expect(captures[1]?.bindings).toEqual(["tenant-a", 12]);
  });

  it("resolves a raw archive key only through a tenant-scoped report lookup", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              id: 12,
              report_type: "dmarc-aggregate",
              r2_key: "raw/dmarc-aggregate/2026-08-18/synthetic.xml",
              holds_failure_report: 0,
            },
          ],
        ],
        captures,
      ),
    );

    await expect(repository.findReportArchiveReference("tenant-a", 12)).resolves.toEqual({
      reportId: 12,
      reportType: "dmarc-aggregate",
      r2Key: "raw/dmarc-aggregate/2026-08-18/synthetic.xml",
      holdsFailureReport: false,
      rawDeletedAt: null,
    });
    expect(captures[0]?.bindings).toEqual(["tenant-a", 12]);
  });

  it("returns field-complete stored evidence through a tenant-first lookup", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              id: 12,
              report_type: "dmarc-aggregate",
              r2_key: "raw/dmarc-aggregate/2026-08-18/synthetic.xml",
              received_at: "2026-08-18T00:00:00.000Z",
              schema_generation: "rfc9990",
              raw_size: 321,
              sha256: "a".repeat(64),
              authenticity_envelope_from: "receiver@example.invalid",
              authenticity_spf_aligned: null,
              authenticity_dkim_aligned: null,
              authenticity_assessed_at: null,
              authenticity_detail: null,
            },
          ],
          [],
          [],
          [
            {
              tenant_id: "tenant-a",
              report_id: 12,
              override_id: "override-active",
              decision: "include",
              reason: "Reviewed stored evidence.",
              actor: "operator@example.invalid",
              at: "2026-08-20T00:00:00.000Z",
              commit_order: 2,
              replay_state: "in-flight",
            },
          ],
        ],
        captures,
      ),
    );

    await expect(repository.findReportEvidence("tenant-a", 12)).resolves.toEqual({
      evidenceRecorded: true,
      reportId: 12,
      objectKey: "raw/dmarc-aggregate/2026-08-18/synthetic.xml",
      receivedAt: "2026-08-18T00:00:00.000Z",
      rawSize: 321,
      sha256: "a".repeat(64),
      detectedFormat: "dmarc-aggregate",
      schemaGeneration: "rfc9990",
      warnings: [],
      authenticity: {
        envelopeFrom: "receiver@example.invalid",
        spfAligned: null,
        dkimAligned: null,
        assessedAt: null,
        detail: null,
        provenance: null,
        confidenceScore: null,
        flagged: null,
        excludedFromAnalyticsByDefault: null,
        reasons: null,
        override: {
          decision: "include",
          reason: "Reviewed stored evidence.",
          actor: "operator@example.invalid",
          at: "2026-08-20T00:00:00.000Z",
          replayState: "pending",
        },
      },
    });
    expect(captures[0]?.bindings).toEqual(["tenant-a", 12]);
    expect(captures[1]?.bindings).toEqual(["tenant-a", 12]);
    expect(captures[3]?.sql).toContain("ORDER BY override.report_id, override.commit_order DESC");
  });

  it("does not fabricate evidence for a pre-migration report", async () => {
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              id: 12,
              report_type: "dmarc-aggregate",
              r2_key: "raw/dmarc-aggregate/2026-08-18/synthetic.xml",
              received_at: "2026-08-18T00:00:00.000Z",
              schema_generation: "rfc9990",
              raw_size: null,
              sha256: null,
              authenticity_envelope_from: null,
              authenticity_spf_aligned: null,
              authenticity_dkim_aligned: null,
              authenticity_assessed_at: null,
              authenticity_detail: null,
            },
          ],
        ],
        [],
      ),
    );

    await expect(repository.findReportEvidence("tenant-a", 12)).resolves.toMatchObject({
      evidenceRecorded: false,
      reportId: 12,
      reason: "predates-evidence-capture",
      rawSize: null,
      sha256: null,
      warnings: null,
      authenticity: null,
    });
  });

  it("exposes the retained archive key on tenant-scoped triage items", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              id: 4,
              r2_key: "raw/unknown/2026-08-18/synthetic.eml",
              report_type_hint: "unknown",
              detected_report_type: null,
              kind: "unknown",
              received_at: "2026-08-18T00:00:00.000Z",
              error_code: "unrecognised-format",
              error_detail: "No supported report was found.",
              reprocess_status: "pending",
            },
          ],
        ],
        captures,
      ),
    );

    await expect(
      repository.listTriageBrowserItems("tenant-a", "example.invalid", 10),
    ).resolves.toEqual([
      {
        id: 4,
        objectKey: "raw/unknown/2026-08-18/synthetic.eml",
        reportTypeHint: "unknown",
        detectedReportType: null,
        kind: "unknown",
        receivedAt: "2026-08-18T00:00:00.000Z",
        errorCode: "unrecognised-format",
        errorDetail: "No supported report was found.",
        reprocessStatus: "pending",
      },
    ]);
    expect(captures[0]?.bindings).toEqual(["tenant-a", "example.invalid", 10]);
    expect(captures[0]?.sql).toContain("policy_domain = ?");
  });

  it("fails closed when any returned row crosses the tenant boundary", async () => {
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-b",
              id: 1,
              report_type_hint: "unknown",
              detected_report_type: null,
              kind: "unknown",
              received_at: "2026-08-18T00:00:00.000Z",
              error_code: "unrecognised-format",
              error_detail: "No supported report was found.",
              reprocess_status: "pending",
            },
          ],
        ],
        [],
      ),
    );

    await expect(
      repository.listTriageBrowserItems("tenant-a", "example.invalid", 10),
    ).rejects.toThrow("tenant boundary");
  });

  it("keeps import status pending until the receipt records completion, parsing, or dead-lettering", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              received_at: "2026-08-18T00:00:00.000Z",
              parsed_at: null,
              completed_at: null,
              external_dependency_failed_at: null,
              dead_lettered_at: null,
            },
          ],
        ],
        captures,
      ),
    );

    const status = await repository.findImportStatus?.(
      "tenant-a",
      "raw/unknown/2026-08-18/01ARZ3NDEKTSV4RRFFQ69G5FAV.zip",
    );
    expect(status).toEqual({
      objectKey: "raw/unknown/2026-08-18/01ARZ3NDEKTSV4RRFFQ69G5FAV.zip",
      state: "pending",
      reports: [],
      triageItems: [],
      receipt: {
        receivedAt: "2026-08-18T00:00:00.000Z",
        parsedAt: null,
        completedAt: null,
        externalDependencyFailedAt: null,
        deadLetteredAt: null,
      },
    });
    expect(captures).toHaveLength(1);
    expect(captures[0]?.sql).toContain("FROM ingest_receipt_event");
  });

  it("returns terminal triage outcome once completed_at is recorded even when parsed_at is null", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReportsFeatureRepository(
      database(
        [
          [
            {
              tenant_id: "tenant-a",
              received_at: "2026-08-18T00:00:00.000Z",
              parsed_at: null,
              completed_at: "2026-08-18T00:00:04.000Z",
              external_dependency_failed_at: null,
              dead_lettered_at: null,
            },
          ],
          [],
          [
            {
              tenant_id: "tenant-a",
              id: 9,
              kind: "unmonitored",
              policy_domain: "other.example.invalid",
              report_type_hint: "unknown",
              detected_report_type: "dmarc-aggregate",
              error_code: "unmonitored-domain",
              error_detail: "policy domain other.example.invalid is not monitored",
              reprocess_status: "pending",
            },
          ],
        ],
        captures,
      ),
    );

    const status = await repository.findImportStatus?.(
      "tenant-a",
      "raw/unknown/2026-08-18/01ARZ3NDEKTSV4RRFFQ69G5FAV.zip",
    );
    expect(status).toMatchObject({
      state: "triage",
      reports: [],
      triageItems: [
        expect.objectContaining({
          kind: "unmonitored",
          policyDomain: "other.example.invalid",
        }),
      ],
      receipt: {
        parsedAt: null,
        completedAt: "2026-08-18T00:00:04.000Z",
      },
    });
    expect(captures).toHaveLength(3);
    expect(captures[0]?.sql).toContain("FROM ingest_receipt_event");
    expect(captures[1]?.sql).toContain("ORDER BY policy_domain ASC, report_type ASC, id ASC");
  });
});
