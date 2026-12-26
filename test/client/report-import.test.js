import { describe, expect, it, vi } from "vitest";

import {
  contentTypeForReportFile,
  importReportFile,
  pollForImportStatus,
  reprocessArchivedReport,
} from "../../src/client/report-surface.jsx";

describe("report import client", () => {
  it("submits raw bytes for the selected policy domain and preserves ImportOutcome", async () => {
    const file = { name: "aggregate.xml", type: "", size: 14 };
    const outcome = {
      source: "operator-upload",
      objectKey: "raw/dmarc-aggregate/2026-08-19/01K00000000000000000000000.xml",
      detectedFormat: "dmarc-aggregate",
      rawSize: 14,
      sha256: "a".repeat(64),
      queued: true,
      rejectedReason: null,
    };
    const request = vi.fn().mockResolvedValue(
      new globalThis.Response(JSON.stringify({ status: "ok", data: { import: outcome } }), {
        status: 202,
        headers: { "content-type": "application/json" },
      }),
    );

    await expect(importReportFile("policy.example.invalid", file, request)).resolves.toEqual(
      outcome,
    );
    expect(request).toHaveBeenCalledWith(
      "/api/v1/reports/import?policyDomain=policy.example.invalid",
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/xml",
        },
        body: file,
      },
    );
  });

  it("uses supported browser media types and transport-only extension fallbacks", () => {
    expect(
      contentTypeForReportFile({
        name: "saved-message.bin",
        type: "message/rfc822",
      }),
    ).toBe("message/rfc822");
    expect(contentTypeForReportFile({ name: "aggregate.XML", type: "" })).toBe("application/xml");
    expect(contentTypeForReportFile({ name: "report.txt", type: "text/plain" })).toBeNull();
  });

  it("returns the API rejection reason for one file without changing the wire shape", async () => {
    const request = vi.fn().mockResolvedValue(
      new globalThis.Response(
        JSON.stringify({
          status: "error",
          error: {
            code: "invalid-request",
            message: "Report body is too large.",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      ),
    );

    await expect(
      importReportFile(
        "policy.example.invalid",
        { name: "large.json", type: "application/json", size: 99 },
        request,
      ),
    ).rejects.toThrow("Report body is too large.");
  });

  it("rejects malformed success data instead of inventing outcome fields", async () => {
    const request = vi.fn().mockResolvedValue(
      new globalThis.Response(JSON.stringify({ status: "ok", data: { import: {} } }), {
        status: 202,
        headers: { "content-type": "application/json" },
      }),
    );

    await expect(
      importReportFile(
        "policy.example.invalid",
        { name: "report.json", type: "application/json", size: 10 },
        request,
      ),
    ).rejects.toThrow("The import response was invalid.");
  });

  it("reprocesses a tenant-owned report identity with the frozen JSON body", async () => {
    const reportId = 41;
    const objectKey = "raw/dmarc-aggregate/2026-08-19/01K00000000000000000000000.xml";
    const outcome = {
      source: "archive-reprocess",
      objectKey,
      detectedFormat: "dmarc-aggregate",
      rawSize: 14,
      sha256: "c".repeat(64),
      queued: true,
      rejectedReason: null,
    };
    const request = vi.fn().mockResolvedValue(
      new globalThis.Response(JSON.stringify({ status: "ok", data: { import: outcome } }), {
        status: 202,
        headers: { "content-type": "application/json" },
      }),
    );

    await expect(reprocessArchivedReport(reportId, request)).resolves.toEqual(outcome);
    expect(request).toHaveBeenCalledWith("/api/v1/reports/reprocess", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ reportId }),
    });
  });

  it("accepts honest pre-parse status fields on 202 and polls import status until terminal", async () => {
    const objectKey = "raw/unknown/2026-08-19/01K00000000000000000000002.gz";
    const outcome = {
      source: "operator-upload",
      objectKey,
      detectedFormat: "unknown",
      rawSize: 42,
      sha256: "b".repeat(64),
      queued: true,
      rejectedReason: null,
      selectedPolicyDomain: "selected.example.invalid",
      parseStatus: "pending",
      statusDetail:
        "Queued for parsing. Report type and policy domain are not yet known until parsing finishes.",
    };
    const importRequest = vi.fn().mockResolvedValue(
      new globalThis.Response(JSON.stringify({ status: "ok", data: { import: outcome } }), {
        status: 202,
        headers: { "content-type": "application/json" },
      }),
    );

    await expect(
      importReportFile(
        "selected.example.invalid",
        { name: "report.xml.gz", type: "application/gzip", size: 42 },
        importRequest,
      ),
    ).resolves.toEqual(outcome);

    const statusRequest = vi
      .fn()
      .mockResolvedValueOnce(
        new globalThis.Response(
          JSON.stringify({
            status: "ok",
            data: {
              importStatus: {
                objectKey,
                state: "pending",
                reports: [],
                triageItems: [],
                receipt: null,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new globalThis.Response(
          JSON.stringify({
            status: "ok",
            data: {
              importStatus: {
                objectKey,
                state: "stored",
                reports: [
                  {
                    id: 12,
                    reportType: "dmarc-aggregate",
                    policyDomain: "other.example.invalid",
                    reporterName: "Example Reporter",
                    receivedAt: "2026-08-19T12:00:05.000Z",
                    recordCount: 2,
                  },
                ],
                triageItems: [],
                receipt: {
                  receivedAt: "2026-08-19T12:00:01.000Z",
                  parsedAt: "2026-08-19T12:00:05.000Z",
                  externalDependencyFailedAt: null,
                  deadLetteredAt: null,
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

    const resolved = await pollForImportStatus(objectKey, {
      request: statusRequest,
      wait: () => Promise.resolve(),
      initialDelayMs: 0,
      intervalMs: 0,
      maxAttempts: 3,
    });

    expect(statusRequest).toHaveBeenCalledTimes(2);
    expect(statusRequest).toHaveBeenCalledWith(
      `/api/v1/reports/import-status?objectKey=${encodeURIComponent(objectKey)}`,
      { headers: { accept: "application/json" } },
    );
    expect(resolved).toMatchObject({
      state: "stored",
      reports: [
        expect.objectContaining({
          reportType: "dmarc-aggregate",
          policyDomain: "other.example.invalid",
        }),
      ],
    });
  });
});
