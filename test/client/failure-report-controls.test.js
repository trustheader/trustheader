import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  deleteFailureReport,
  FAILURE_REPORT_DELETION_NOTICE,
  FailureReportDetailView,
  formatFailureReportPurgeStatus,
  loadFailureReportDetail,
  purgeFailureReportsForDomain,
  shouldShowFailureReportPurge,
} from "../../src/client/reports.jsx";

describe("failure-report detail and deletion controls", () => {
  it("loads one detail by report ID and keeps response-only private fields out of the projection", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        Response.json({
          status: "ok",
          data: {
            failureReport: {
              id: 17,
              title: "Unknown source",
              receivedAt: "2026-08-24T09:00:00.000Z",
              feedbackType: "auth-failure",
              authFailure: ["dmarc"],
              schemaGeneration: "rfc9991",
              sourceIp: null,
              originalMailFrom: redactedDomain("sender.example.invalid"),
              originalRecipient: redactedDomain("recipient.example.invalid"),
              messageBody: discarded("Message content was discarded on receipt."),
              subject: discarded("The subject was discarded on receipt."),
              unnamedHeaders: discarded("Unnamed headers were discarded on receipt."),
              aggregateCorrelation: {
                state: "not-found",
                detail: "No aggregate report matched this source and domain.",
              },
              body: "must never render",
              subjectText: "must never render",
              originalRecipientAddress: "must never render",
            },
          },
        }),
      ),
    );

    const detail = await loadFailureReportDetail(17, request);

    expect(request).toHaveBeenCalledWith("/api/v1/failure-reports/17", {
      headers: { accept: "application/json" },
    });
    expect(detail).not.toHaveProperty("body");
    expect(detail).not.toHaveProperty("subjectText");
    expect(detail).not.toHaveProperty("originalRecipientAddress");
    expect(JSON.stringify(detail)).not.toContain("must never render");
  });

  it.each([
    ["messageBody", { state: "retained", value: "private content" }],
    ["subject", { state: "retained", value: "private subject" }],
    ["unnamedHeaders", { state: "retained", value: "X-Private: value" }],
    ["originalRecipient", redactedDomain("local@recipient.example.invalid")],
    ["originalRecipient", redactedDomain("discarded-local-part")],
  ])("rejects a detail that violates the parse-time privacy floor at %s", async (field, value) => {
    const response = safeDetail();
    response[field] = value;
    const request = vi.fn(() =>
      Promise.resolve(Response.json({ status: "ok", data: { failureReport: response } })),
    );

    await expect(loadFailureReportDetail(17, request)).rejects.toThrow(
      "The failure report detail response was invalid",
    );
  });

  it("deletes only the selected report through a bodyless tenant-scoped route", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        Response.json({
          status: "ok",
          data: { purge: { status: "purged", reportId: 17 } },
        }),
      ),
    );

    await expect(deleteFailureReport(17, request)).resolves.toEqual({
      status: "purged",
      reportId: 17,
    });
    expect(request).toHaveBeenCalledWith("/api/v1/failure-reports/17", {
      method: "DELETE",
      headers: { accept: "application/json" },
    });
  });

  it("uses a native modal for the failure report confirmation (console accessibility)", () => {
    const markup = renderToStaticMarkup(
      createElement(FailureReportDetailView, { detail: safeDetail(), confirming: true }),
    );
    expect(markup).toMatch(/<dialog(?=[^>]*aria-modal="true")(?=[^>]*role="alertdialog")/u);
  });

  it("renders only retained fields and states the complete destructive blast radius", () => {
    const markup = renderToStaticMarkup(
      createElement(FailureReportDetailView, {
        detail: safeDetail(),
        confirming: true,
        deleting: false,
        onRequestDelete: () => {},
        onCancelDelete: () => {},
        onConfirmDelete: () => {},
      }),
    );

    expect(markup).toContain('role="alertdialog"');
    expect(FAILURE_REPORT_DELETION_NOTICE).toContain("raw archived object");
    expect(markup).toContain("content-free purge tombstone");
    expect(markup).toContain("Other reports and archived objects are not removed");
    expect(markup).toContain("Authentication failure");
    expect(markup).toContain("sender.example.invalid");
    expect(markup).not.toContain("private content");
    expect(markup).not.toContain("private subject");
    expect(markup).not.toContain("X-Private");
  });

  it("purges one bounded domain page through a bodyless request and validates exact IDs", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        Response.json({
          status: "ok",
          data: { purge: { purgedReportIds: [17, 18], hasMore: true } },
        }),
      ),
    );

    await expect(purgeFailureReportsForDomain("example.invalid", request)).resolves.toEqual({
      purgedReportIds: [17, 18],
      hasMore: true,
    });
    expect(request).toHaveBeenCalledWith(
      "/api/v1/failure-reports?policyDomain=example.invalid&limit=16",
      { method: "DELETE", headers: { accept: "application/json" } },
    );
  });

  it("keeps bounded purge controls available when the server says more reports remain", () => {
    expect(shouldShowFailureReportPurge([], "example.invalid", true)).toBe(true);
    expect(shouldShowFailureReportPurge([], "example.invalid", false)).toBe(false);
    expect(shouldShowFailureReportPurge([{ id: 17 }], "example.invalid", false)).toBe(true);
    expect(shouldShowFailureReportPurge([{ id: 17 }], "EXAMPLE.INVALID", false)).toBe(true);
    expect(shouldShowFailureReportPurge([], "all", true)).toBe(false);
  });

  it("uses grammatically exact bounded-purge status text", () => {
    expect(formatFailureReportPurgeStatus({ purgedReportIds: [17], hasMore: true })).toBe(
      "1 failure report was permanently deleted. More remain for this domain.",
    );
    expect(formatFailureReportPurgeStatus({ purgedReportIds: [17, 18], hasMore: false })).toBe(
      "2 failure reports were permanently deleted. No further bounded purge is required.",
    );
  });
});

function safeDetail() {
  return {
    id: 17,
    title: "Unknown source",
    receivedAt: "2026-08-24T09:00:00.000Z",
    feedbackType: "auth-failure",
    authFailure: ["dmarc"],
    identityAlignment: null,
    deliveryResult: null,
    reportedDomain: "example.invalid",
    sourceIp: null,
    arrivalDate: null,
    originalEnvelopeId: null,
    originalMailFromDomain: "sender.example.invalid",
    originalRcptToDomain: "recipient.example.invalid",
    dkimDomain: null,
    dkimSelector: null,
    dkimIdentityDomain: null,
    spfDns: null,
    schemaGeneration: "rfc9991",
    originalMailFrom: redactedDomain("sender.example.invalid"),
    originalRecipient: redactedDomain("recipient.example.invalid"),
    messageBody: discarded("Message content was discarded on receipt."),
    subject: discarded("The subject was discarded on receipt."),
    unnamedHeaders: discarded("Unnamed headers were discarded on receipt."),
    aggregateCorrelation: {
      state: "not-found",
      detail: "No aggregate report matched this source and domain.",
    },
  };
}

function discarded(reason) {
  return { state: "redacted", retainedValue: null, reason };
}

function redactedDomain(domain) {
  return {
    state: "redacted",
    retainedValue: domain,
    reason: "The local-part was discarded on receipt.",
  };
}
