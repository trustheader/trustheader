import { describe, expect, it, vi } from "vitest";

import {
  contentTypeForReportFile,
  createImportStatusPollScheduler,
  importReportFile,
  parseRetryAfterMs,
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
      scheduler: createImportStatusPollScheduler({ minRequestSpacingMs: 0 }),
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

  it("coordinates concurrent pollers under a shared request spacing budget", async () => {
    let currentTime = 10_000;
    const wait = (ms) => {
      currentTime += ms;
      return Promise.resolve();
    };
    const scheduler = createImportStatusPollScheduler({
      minRequestSpacingMs: 1_500,
      now: () => currentTime,
    });
    const requestTimestamps = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const attemptsByKey = new Map();

    const request = vi.fn(async (url) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      requestTimestamps.push(currentTime);
      const parsed = new globalThis.URL(url, "https://dashboard.example.invalid");
      const objectKey = parsed.searchParams.get("objectKey");
      const count = (attemptsByKey.get(objectKey) ?? 0) + 1;
      attemptsByKey.set(objectKey, count);
      await Promise.resolve();
      inFlight -= 1;
      const terminal = count >= 2;
      return new globalThis.Response(
        JSON.stringify({
          status: "ok",
          data: {
            importStatus: terminal
              ? {
                  objectKey,
                  state: "stored",
                  reports: [
                    {
                      id: count,
                      reportType: "dmarc-aggregate",
                      policyDomain: "selected.example.invalid",
                      reporterName: "Example Reporter",
                      receivedAt: "2026-08-19T12:00:05.000Z",
                      recordCount: 1,
                    },
                  ],
                  triageItems: [],
                  receipt: {
                    receivedAt: "2026-08-19T12:00:01.000Z",
                    parsedAt: "2026-08-19T12:00:05.000Z",
                    completedAt: "2026-08-19T12:00:05.000Z",
                    externalDependencyFailedAt: null,
                    deadLetteredAt: null,
                  },
                }
              : {
                  objectKey,
                  state: "pending",
                  reports: [],
                  triageItems: [],
                  receipt: null,
                },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const keys = Array.from(
      { length: 8 },
      (_, index) => `raw/unknown/2026-08-19/01K0000000000000000000000${String(index)}.gz`,
    );
    const results = await Promise.all(
      keys.map((key) =>
        pollForImportStatus(key, {
          request,
          wait,
          now: () => currentTime,
          scheduler,
          initialDelayMs: 0,
          intervalMs: 0,
          maxAttempts: 5,
        }),
      ),
    );

    expect(results.every((status) => status.state === "stored")).toBe(true);
    expect(maxInFlight).toBe(1);
    expect(requestTimestamps).toHaveLength(16);
    for (let index = 1; index < requestTimestamps.length; index += 1) {
      expect(requestTimestamps[index] - requestTimestamps[index - 1]).toBeGreaterThanOrEqual(1_500);
    }
  });

  it("honors HTTP 429 Retry-After across shared pollers and falls back cleanly when header is absent", async () => {
    expect(parseRetryAfterMs("7", 1_000)).toBe(7_000);
    expect(parseRetryAfterMs("Thu, 01 Jan 1970 00:00:10 GMT", 4_000)).toBe(6_000);
    expect(parseRetryAfterMs("999", 1_000)).toBe(60_000);
    expect(parseRetryAfterMs("not-a-date", 1_000)).toBeNull();
    expect(parseRetryAfterMs(null, 1_000)).toBeNull();

    let currentTime = 50_000;
    const waited = [];
    const wait = (ms) => {
      waited.push(ms);
      currentTime += ms;
      return Promise.resolve();
    };
    const scheduler = createImportStatusPollScheduler({
      minRequestSpacingMs: 1_500,
      now: () => currentTime,
    });

    const keyA = "raw/unknown/2026-08-19/01K00000000000000000000010.gz";
    const keyB = "raw/unknown/2026-08-19/01K00000000000000000000011.gz";
    const timestamps = [];
    let callNumber = 0;

    const request = vi.fn(async (url) => {
      callNumber += 1;
      timestamps.push(currentTime);
      const parsed = new globalThis.URL(url, "https://dashboard.example.invalid");
      const objectKey = parsed.searchParams.get("objectKey");
      if (callNumber === 1) {
        return new globalThis.Response(
          JSON.stringify({
            status: "error",
            error: { code: "rate-limit-exceeded", message: "Rate limit exceeded" },
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "7",
            },
          },
        );
      }
      if (callNumber === 2) {
        return new globalThis.Response(
          JSON.stringify({
            status: "error",
            error: { code: "rate-limit-exceeded", message: "Rate limit exceeded" },
          }),
          {
            status: 429,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new globalThis.Response(
        JSON.stringify({
          status: "ok",
          data: {
            importStatus: {
              objectKey,
              state: "stored",
              reports: [
                {
                  id: callNumber,
                  reportType: "dmarc-aggregate",
                  policyDomain: "selected.example.invalid",
                  reporterName: "Example Reporter",
                  receivedAt: "2026-08-19T12:00:05.000Z",
                  recordCount: 1,
                },
              ],
              triageItems: [],
              receipt: {
                receivedAt: "2026-08-19T12:00:01.000Z",
                parsedAt: "2026-08-19T12:00:05.000Z",
                completedAt: "2026-08-19T12:00:05.000Z",
                externalDependencyFailedAt: null,
                deadLetteredAt: null,
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const [resultA, resultB] = await Promise.all([
      pollForImportStatus(keyA, {
        request,
        wait,
        now: () => currentTime,
        scheduler,
        initialDelayMs: 0,
        intervalMs: 0,
        maxAttempts: 2,
      }),
      pollForImportStatus(keyB, {
        request,
        wait,
        now: () => currentTime,
        scheduler,
        initialDelayMs: 0,
        intervalMs: 0,
        maxAttempts: 2,
      }),
    ]);

    expect(resultA.state).toBe("stored");
    expect(resultB.state).toBe("stored");
    // Call 1 (keyA) got 429 Retry-After: 7 -> Call 2 (keyB) waited 7_000ms.
    expect(timestamps[1] - timestamps[0]).toBe(7_000);
    // Call 2 (keyB) got 429 with no Retry-After -> Call 3 (keyA retry) waited fallback 5_000ms.
    expect(timestamps[2] - timestamps[1]).toBe(5_000);
    expect(waited).toContain(7_000);
    expect(waited).toContain(5_000);
  });

  it("times out cleanly after repeated 429 responses without masking non-429 errors", async () => {
    const objectKey = "raw/unknown/2026-08-19/01K00000000000000000000012.gz";
    let currentTime = 1_000;
    const wait = (ms) => {
      currentTime += ms;
      return Promise.resolve();
    };
    const always429 = vi.fn(() =>
      Promise.resolve(
        new globalThis.Response(
          JSON.stringify({
            status: "error",
            error: { code: "rate-limit-exceeded", message: "Rate limit exceeded" },
          }),
          {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "2" },
          },
        ),
      ),
    );

    await expect(
      pollForImportStatus(objectKey, {
        request: always429,
        wait,
        now: () => currentTime,
        scheduler: createImportStatusPollScheduler({
          minRequestSpacingMs: 0,
          now: () => currentTime,
        }),
        initialDelayMs: 0,
        intervalMs: 0,
        maxAttempts: 3,
        maxRateLimitRetries: 2,
      }),
    ).rejects.toMatchObject({ name: "ImportStatusTimeoutError" });
    expect(always429).toHaveBeenCalledTimes(3);

    const serverError = vi.fn(() =>
      Promise.resolve(
        new globalThis.Response(
          JSON.stringify({
            status: "error",
            error: { code: "internal-error", message: "Internal server error" },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    await expect(
      pollForImportStatus(objectKey, {
        request: serverError,
        wait,
        now: () => currentTime,
        scheduler: createImportStatusPollScheduler({
          minRequestSpacingMs: 0,
          now: () => currentTime,
        }),
        initialDelayMs: 0,
        intervalMs: 0,
        maxAttempts: 3,
      }),
    ).rejects.toThrow("Internal server error");
    expect(serverError).toHaveBeenCalledTimes(1);
  });
});
