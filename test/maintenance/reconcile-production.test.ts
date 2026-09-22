import { describe, expect, it, vi } from "vitest";

import {
  createTargetReconciliationProcessor,
  RETAINED_RECONCILIATION_BATCH_ITEMS,
} from "../../src/maintenance/reconcile/production";
import type { IngestMessage } from "../../src/shared/types";
import { PermanentQueueFailure } from "../../src/storage/queue-consumer";

const message: IngestMessage = {
  tenantId: "tenant-synthetic",
  r2Key: "raw/unknown/2026-08-23/01TEST.eml",
  reportTypeHint: "unknown",
  envelopeFrom: "example.invalid",
  envelopeTo: "reports.example.invalid",
  messageId: null,
  receivedAt: "2026-08-23T00:00:00.000Z",
  rawSize: 100,
  sha256: "a".repeat(64),
  ingestOrigin: "smtp",
};

describe("retained production reconciliation target gate", () => {
  it("bounds each scheduled production batch below the generic API ceiling", () => {
    expect(RETAINED_RECONCILIATION_BATCH_ITEMS).toBe(10);
  });

  it("screens and processes a TLS reporting attachment", async () => {
    const process = vi.fn(() => Promise.resolve());
    const recordScreening = vi.fn(() => Promise.resolve());
    const processor = createTargetReconciliationProcessor({
      archive: archive(
        multipart(
          "application/tlsrpt+json",
          JSON.stringify({
            "organization-name": "Synthetic",
            "date-range": {
              "start-datetime": "2026-08-22T00:00:00Z",
              "end-datetime": "2026-08-23T00:00:00Z",
            },
            "contact-info": "postmaster@example.invalid",
            "report-id": "synthetic",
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
          }),
          "tlsrpt",
        ),
      ),
      productionProcessor: { process },
      recordScreening,
      maxRawBytes: 1_000_000,
      maxDecompressedBytes: 1_000_000,
    });

    await expect(processor.process(message, 1)).resolves.toEqual({
      targetType: "tlsrpt",
      attachmentIndexes: [0],
    });

    expect(recordScreening).not.toHaveBeenCalled();
    expect(process).toHaveBeenCalledWith(message, 1);
  });

  it("screens and processes a directly archived TLS JSON payload", async () => {
    const process = vi.fn(() => Promise.resolve());
    const recordScreening = vi.fn(() => Promise.resolve());
    const directMessage = {
      ...message,
      r2Key: "raw/unknown/2026-08-23/01TEST.json",
    };
    const processor = createTargetReconciliationProcessor({
      archive: archive(JSON.stringify(tlsReport())),
      productionProcessor: { process },
      recordScreening,
      maxRawBytes: 1_000_000,
      maxDecompressedBytes: 1_000_000,
    });

    await expect(processor.process(directMessage, 1)).resolves.toEqual({
      targetType: "tlsrpt",
      attachmentIndexes: [0],
    });

    expect(recordScreening).not.toHaveBeenCalled();
    expect(process).toHaveBeenCalledWith(directMessage, 1);
  });

  it("selects a standards-shaped failure report without persisting its content", async () => {
    const process = vi.fn(() => Promise.resolve());
    const recordScreening = vi.fn(() => Promise.resolve());
    const processor = createTargetReconciliationProcessor({
      archive: archive(failureMultipart()),
      productionProcessor: { process },
      recordScreening,
      maxRawBytes: 1_000_000,
      maxDecompressedBytes: 1_000_000,
    });

    await expect(processor.process(message, 1)).resolves.toEqual({
      targetType: "dmarc-failure",
      attachmentIndexes: [0],
    });

    expect(process).toHaveBeenCalledWith(message, 1);
    expect(recordScreening).not.toHaveBeenCalled();
  });

  it("leaves a target eligible after a transient production failure", async () => {
    const recordScreening = vi.fn(() => Promise.resolve());
    const processor = createTargetReconciliationProcessor({
      archive: archive(tlsMultipart()),
      productionProcessor: { process: () => Promise.reject(new Error("D1 unavailable")) },
      recordScreening,
      maxRawBytes: 1_000_000,
      maxDecompressedBytes: 1_000_000,
    });

    await expect(processor.process(message, 1)).rejects.toThrow("D1 unavailable");
    expect(recordScreening).not.toHaveBeenCalled();
  });

  it("records a target parser rejection as terminal", async () => {
    const recordScreening = vi.fn(() => Promise.resolve());
    const processor = createTargetReconciliationProcessor({
      archive: archive(tlsMultipart()),
      productionProcessor: {
        process: () =>
          Promise.reject(new PermanentQueueFailure("tlsrpt-parse-failed", "synthetic")),
      },
      recordScreening,
      maxRawBytes: 1_000_000,
      maxDecompressedBytes: 1_000_000,
    });

    await expect(processor.process(message, 1)).rejects.toMatchObject({
      code: "tlsrpt-parse-failed",
    });
    expect(recordScreening).toHaveBeenCalledWith(message, "tlsrpt", expect.any(String));
  });

  it("screens but does not process an aggregate campaign-shaped payload", async () => {
    const process = vi.fn(() => Promise.resolve());
    const recordScreening = vi.fn(() => Promise.resolve());
    const processor = createTargetReconciliationProcessor({
      archive: archive(
        multipart(
          "application/xml",
          "<feedback><report_metadata/><policy_published/><record/></feedback>",
        ),
      ),
      productionProcessor: { process },
      recordScreening,
      maxRawBytes: 1_000_000,
      maxDecompressedBytes: 1_000_000,
    });

    await expect(processor.process(message, 1)).rejects.toMatchObject({
      code: "reconciliation-not-target",
    });
    expect(recordScreening).toHaveBeenCalledWith(message, null, expect.any(String));
    expect(process).not.toHaveBeenCalled();
  });

  it.each([
    "<!DOCTYPE feedback><feedback/>",
    '<!ENTITY expansion SYSTEM "file:///private"><feedback>&expansion;</feedback>',
  ])(
    "retains hostile XML declaration rejection and never reaches production writes",
    async (xml) => {
      const process = vi.fn(() => Promise.resolve());
      const recordScreening = vi.fn(() => Promise.resolve());
      const processor = createTargetReconciliationProcessor({
        archive: archive(multipart("application/xml", xml)),
        productionProcessor: { process },
        recordScreening,
        maxRawBytes: 1_000_000,
        maxDecompressedBytes: 1_000_000,
      });

      let failure: unknown;
      try {
        await processor.process(message, 1);
      } catch (error: unknown) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(PermanentQueueFailure);
      expect(recordScreening).toHaveBeenCalledWith(message, null, expect.any(String));
      expect(process).not.toHaveBeenCalled();
    },
  );
});

function archive(content: string): R2Bucket {
  return {
    get: () =>
      Promise.resolve({
        body: new Response(content).body as ReadableStream<Uint8Array>,
      }),
  } as unknown as R2Bucket;
}

function multipart(contentType: string, content: string, reportType?: string): string {
  return [
    reportType === undefined
      ? 'Content-Type: multipart/mixed; boundary="part"'
      : `Content-Type: multipart/report; report-type="${reportType}"; boundary="part"`,
    "",
    "--part",
    `Content-Type: ${contentType}`,
    "Content-Disposition: attachment; filename=report.dat",
    "",
    content,
    "--part--",
    "",
  ].join("\r\n");
}

function tlsMultipart(): string {
  return multipart("application/tlsrpt+json", JSON.stringify(tlsReport()), "tlsrpt");
}

function tlsReport(): Record<string, unknown> {
  return {
    "organization-name": "Synthetic",
    "date-range": {
      "start-datetime": "2026-08-22T00:00:00Z",
      "end-datetime": "2026-08-23T00:00:00Z",
    },
    "contact-info": "postmaster@example.invalid",
    "report-id": "synthetic",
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
}

function failureMultipart(): string {
  return [
    'Content-Type: multipart/report; report-type=feedback-report; boundary="arf"',
    "Subject: private subject",
    "",
    "--arf",
    "Content-Type: text/plain",
    "",
    "Private body",
    "--arf",
    "Content-Type: message/feedback-report",
    "",
    "Feedback-Type: auth-failure",
    "User-Agent: synthetic",
    "Version: 1",
    "Auth-Failure: dmarc",
    "Reporting-MTA: dns; reporter.example.invalid",
    "Original-Mail-From: private@example.invalid",
    "Reported-Domain: example.invalid",
    "--arf",
    "Content-Type: message/rfc822",
    "",
    "From: private@example.invalid",
    "",
    "Private original body",
    "--arf--",
    "",
  ].join("\r\n");
}
