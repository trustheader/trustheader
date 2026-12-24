import { describe, expect, it } from "vitest";

import {
  type AuthenticityHistoryReport,
  assessReportAuthenticityFromHistory,
  type CurrentAuthenticityReport,
} from "../../src/ingest/authenticity-history";

const RECEIVED_AT = "2026-08-20T00:00:00.000Z";

describe("report authenticity history", () => {
  it("recognises a reporter envelope domain established by five eligible reports", () => {
    const result = assessReportAuthenticityFromHistory(currentReport(), historyReports(5));

    expect(result.baselineCount).toBe(5);
    expect(result.signals.reporterIdentityConsistency).toBe("supporting");
  });

  it("flags a reporter envelope domain absent from an established baseline", () => {
    const result = assessReportAuthenticityFromHistory(
      currentReport({ envelopeFrom: "bounce@unexpected.example.invalid" }),
      historyReports(5),
    );

    expect(result.signals.reporterIdentityConsistency).toBe("concerning");
    expect(result.assessment.reasons[2]).toMatchObject({
      code: "reporter-identity-inconsistent",
      signal: "concerning",
    });
  });

  it("flags a report period longer than seven days without needing history", () => {
    const result = assessReportAuthenticityFromHistory(
      currentReport({
        periodStart: 1_775_865_600,
        periodEnd: 1_776_643_200,
      }),
      [],
    );

    expect(result.signals.reportPeriodPlausibility).toBe("concerning");
  });

  it("accepts a report period within the established median range", () => {
    const result = assessReportAuthenticityFromHistory(currentReport(), historyReports(5));

    expect(result.signals.reportPeriodPlausibility).toBe("supporting");
  });

  it("flags a report period above twice the established median", () => {
    const periodEnd = currentReport().periodEnd;
    const result = assessReportAuthenticityFromHistory(
      currentReport({ periodStart: periodEnd - 2 * 86_400 - 1 }),
      historyReports(5),
    );

    expect(result.signals.reportPeriodPlausibility).toBe("concerning");
  });

  it("flags volume above four times the established median", () => {
    const result = assessReportAuthenticityFromHistory(
      currentReport({ volume: 401 }),
      historyReports(5),
    );

    expect(result.signals.reportVolumePlausibility).toBe("concerning");
  });

  it("permits a zero-record report against an established baseline", () => {
    const result = assessReportAuthenticityFromHistory(
      currentReport({ volume: 0 }),
      historyReports(5),
    );

    expect(result.signals.reportVolumePlausibility).toBe("supporting");
  });

  it("retains and excludes a trusted sender-authentication failure by default", () => {
    const input = currentReport({
      authenticationEvidence: {
        provenance: {
          source: "arc-sealed-receipt",
          sourceEventId: "event-current",
          observedAt: RECEIVED_AT,
        },
        senderAuthentication: "fail",
        spfAligned: false,
        dkimAligned: false,
        reasonCode: "arc-sealed-verdict",
      },
    });

    const result = assessReportAuthenticityFromHistory(input, historyReports(5));

    expect(result.assessment).toMatchObject({
      flagged: true,
      excludeFromAnalyticsByDefault: true,
    });
  });

  it("matches a trusted envelope subdomain to the claimed reporter domain", () => {
    const result = assessReportAuthenticityFromHistory(currentReport(), []);

    expect(result.signals.reporterDomainMatch).toBe("supporting");
  });

  it("keeps history-derived signals unknown below five eligible reports", () => {
    const result = assessReportAuthenticityFromHistory(currentReport(), historyReports(4));

    expect(result.baselineCount).toBe(4);
    expect(result.signals).toMatchObject({
      reporterIdentityConsistency: "unknown",
      reportPeriodPlausibility: "unknown",
      reportVolumePlausibility: "unknown",
    });
  });

  it("limits an eligible baseline to the most recent 30 reports", () => {
    const result = assessReportAuthenticityFromHistory(currentReport(), historyReports(31));

    expect(result.baselineCount).toBe(30);
  });

  it("excludes old, duplicate, unprovenanced and operator-excluded history", () => {
    const history = historyReports(5);
    const first = requiredHistoryReport(history, 0);
    const second = requiredHistoryReport(history, 1);
    const third = requiredHistoryReport(history, 2);
    history.push({
      ...first,
      receivedAt: "2026-08-19T12:00:00.000Z",
    });
    history.push({ ...first, receivedAt: "2026-05-20T00:00:00.000Z" });
    history.push({ ...second, provenance: null });
    history.push({ ...third, effectiveDisposition: "exclude" });

    const result = assessReportAuthenticityFromHistory(currentReport(), history);

    expect(result.baselineCount).toBe(5);
  });

  it("excludes receipt-only SMTP provenance from the authenticity baseline", () => {
    const history = historyReports(5);
    const receiptOnly = requiredHistoryReport(history, 0);
    if (receiptOnly.provenance === null) throw new Error("Expected baseline provenance.");
    history[0] = {
      ...receiptOnly,
      provenance: {
        ...receiptOnly.provenance,
        sourceEventId: null,
      },
    };

    const result = assessReportAuthenticityFromHistory(currentReport(), history);

    expect(result.baselineCount).toBe(4);
  });

  it("does not include a replayed current report in its own baseline", () => {
    const current = currentReport();
    const duplicate = {
      ...requiredHistoryReport(historyReports(1), 0),
      reportType: current.reportType,
      reporterEmail: current.reporterEmail,
      externalReportId: current.externalReportId,
      periodStart: current.periodStart,
      periodEnd: current.periodEnd,
    };

    const result = assessReportAuthenticityFromHistory(current, [duplicate]);

    expect(result.baselineCount).toBe(0);
  });

  it("does not retain report content or sender-supplied header fields", () => {
    const marker = "private-message-content-marker";
    const input = {
      ...currentReport(),
      body: marker,
      subject: marker,
      headers: { "Authentication-Results": `spf=pass ${marker}` },
    };

    const result = assessReportAuthenticityFromHistory(input, historyReports(5));

    expect(JSON.stringify(result)).not.toContain(marker);
  });

  it("does not treat an operator upload as trusted envelope evidence", () => {
    const input = currentReport({
      authenticationEvidence: {
        provenance: {
          source: "operator-upload",
          sourceEventId: null,
          observedAt: RECEIVED_AT,
        },
        senderAuthentication: "unknown",
        spfAligned: null,
        dkimAligned: null,
        reasonCode: "operator-upload",
      },
    });

    const result = assessReportAuthenticityFromHistory(input, historyReports(5));

    expect(result.signals.reporterDomainMatch).toBe("unknown");
    expect(result.signals.reporterIdentityConsistency).toBe("unknown");
  });

  it("normalizes reporter domains with long runs of dots in linear time", () => {
    const input = currentReport({
      reporterEmail: `reports@${".".repeat(25_000)}receiver.example.invalid`,
    });

    const started = performance.now();
    const result = assessReportAuthenticityFromHistory(input, []);
    const elapsedMs = performance.now() - started;

    expect(result.signals.reporterDomainMatch).toBe("concerning");
    expect(elapsedMs).toBeLessThan(250);
  });
});

function currentReport(
  overrides: Partial<CurrentAuthenticityReport> = {},
): CurrentAuthenticityReport {
  return {
    reportType: "dmarc-aggregate",
    reporterEmail: "reports@receiver.example.invalid",
    externalReportId: "current-report",
    policyDomain: "monitored.example.invalid",
    envelopeFrom: "bounce@mail.receiver.example.invalid",
    periodStart: 1_776_556_800,
    periodEnd: 1_776_643_200,
    receivedAt: RECEIVED_AT,
    volume: 100,
    authenticationEvidence: {
      provenance: {
        source: "arc-sealed-receipt",
        sourceEventId: "event-current",
        observedAt: RECEIVED_AT,
      },
      senderAuthentication: "pass",
      spfAligned: true,
      dkimAligned: null,
      reasonCode: "arc-sealed-verdict",
    },
    ...overrides,
  };
}

function historyReports(count: number): AuthenticityHistoryReport[] {
  const receivedAt = Date.parse(RECEIVED_AT);
  return Array.from({ length: count }, (_, index) => ({
    reportType: "dmarc-aggregate",
    reporterEmail: "reports@receiver.example.invalid",
    externalReportId: `earlier-${String(index)}`,
    policyDomain: "monitored.example.invalid",
    envelopeFrom: "bounce@mail.receiver.example.invalid",
    periodStart: 1_776_556_800 - (index + 1) * 86_400,
    periodEnd: 1_776_643_200 - (index + 1) * 86_400,
    receivedAt: new Date(receivedAt - (index + 1) * 86_400_000).toISOString(),
    volume: 100,
    provenance: {
      source: "arc-sealed-receipt",
      sourceEventId: `event-${String(index)}`,
      observedAt: new Date(receivedAt - (index + 1) * 86_400_000).toISOString(),
    },
    effectiveDisposition: "include",
  }));
}

function requiredHistoryReport(
  history: readonly AuthenticityHistoryReport[],
  index: number,
): AuthenticityHistoryReport {
  const report = history[index];
  if (report === undefined) throw new Error("Missing test history report.");
  return report;
}
