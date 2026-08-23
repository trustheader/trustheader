import { describe, expect, it } from "vitest";

import {
  alertEmailTemplateKind,
  renderAlertDispatchEmail,
  renderAlertEmail,
  renderDailyDigestEmail,
  type AlertEmailInput,
} from "../../src/alerting/email-templates";

const links = {
  surfaceHref: "https://app.example.invalid/explaining-surface",
  settingsHref: "https://app.example.invalid/alerts",
};

const inputs: readonly AlertEmailInput[] = [
  {
    kind: "compliance-regression",
    policyDomain: "example.com",
    previousAlignedPercent: 96.1,
    currentAlignedPercent: 81.9,
    responsibleSources: ["192.0.2.10", "192.0.2.11"],
    ...links,
  },
  {
    kind: "new-sender",
    policyDomain: "example.com",
    sourceIp: "192.0.2.12",
    messageCount: 340,
    observationHours: 24,
    previouslyObserved: false,
    ...links,
  },
  {
    kind: "policy-downgrade",
    policyDomain: "example.com",
    previousPolicy: "p=reject",
    currentPolicy: "p=none",
    previousRecord: "v=DMARC1; p=reject",
    currentRecord: "v=DMARC1; p=none",
    trustheaderInitiated: false,
    ...links,
  },
  {
    kind: "failure-spike",
    policyDomain: "example.com",
    mechanism: "SPF",
    multiplier: 3.4,
    currentFailurePercent: 11.2,
    baselineFailurePercent: 3.3,
    baselineDays: 14,
    responsibleSources: ["192.0.2.13"],
    ...links,
  },
  {
    kind: "tls-delivery",
    policyDomain: "example.com",
    resultType: "certificate-expired",
    mxHost: "mx1.example.com",
    failedSessions: 17,
    reportingSenders: 2,
    ...links,
  },
  {
    kind: "daily-digest",
    channelId: "primary-email",
    periodStart: "2026-08-18T00:00:00.000Z",
    periodEnd: "2026-08-19T00:00:00.000Z",
    domains: [
      {
        policyDomain: "example.com",
        state: "healthy",
        summary: "Verified and current",
        surfaceHref: "https://app.example.invalid/domains/example.com",
      },
    ],
    findings: [
      {
        title: "New sender needs review",
        detail: "Observed in the digest period.",
        surfaceHref: "https://app.example.invalid/sources/192.0.2.12",
      },
    ],
    ...links,
  },
];

describe("TrustHeader email templates", () => {
  it.each(inputs)("renders $kind as table HTML and equivalent text", (input) => {
    const rendered = renderAlertEmail(input);

    expect(rendered.subject).toBeTruthy();
    expect(rendered.html).toContain("TrustHeader");
    expect(rendered.html).toContain('role="presentation"');
    expect(rendered.html).toContain('width="600"');
    expect(rendered.html).toContain(links.surfaceHref);
    expect(rendered.html).toContain(links.settingsHref);
    expect(rendered.text).toContain("TrustHeader");
    expect(rendered.text).toContain(links.surfaceHref);
    expect(rendered.text).toContain(links.settingsHref);
    expect(rendered.html).not.toContain("trustheader.io");
  });

  it("marks unavailable evidence instead of turning it into zero", () => {
    const rendered = renderAlertEmail({
      kind: "tls-delivery",
      policyDomain: "example.com",
      resultType: "certificate-expired",
      mxHost: null,
      failedSessions: null,
      reportingSenders: null,
      ...links,
    });

    expect(rendered.html).toContain("Unavailable");
    expect(rendered.text).toContain("Failed sessions: Unavailable");
    expect(rendered.text).not.toContain("Failed sessions: 0");
  });

  it("uses singular TLS sender copy and includes the new-sender period in HTML", () => {
    const tls = renderAlertEmail({
      kind: "tls-delivery",
      policyDomain: "example.com",
      resultType: "certificate-expired",
      mxHost: "mx1.example.com",
      failedSessions: 1,
      reportingSenders: 1,
      ...links,
    });
    expect(tls.html).toContain("1 reporting sender submitted");
    expect(tls.html).not.toContain("1 reporting senders");

    const sender = renderAlertEmail({
      kind: "new-sender",
      policyDomain: "example.com",
      sourceIp: "192.0.2.20",
      messageCount: 12,
      observationHours: 24,
      previouslyObserved: false,
      ...links,
    });
    expect(sender.html).toContain("Last 24 hours");
    expect(sender.text).toContain("Period: Last 24 hours");
  });

  it("renders the digest as daily with half-open boundaries and snapshotted links", () => {
    const input = inputs.at(-1);
    if (input?.kind !== "daily-digest") throw new Error("digest fixture missing");
    const rendered = renderAlertEmail(input);

    expect(rendered.subject).toContain("daily");
    expect(rendered.html).toContain("Daily digest");
    expect(rendered.html).not.toContain("Weekly");
    expect(rendered.text).toContain("Period: [2026-08-18T00:00:00.000Z, 2026-08-19T00:00:00.000Z)");
    expect(rendered.text).toContain("https://app.example.invalid/sources/192.0.2.12");
  });

  it("escapes hostile persisted values in HTML", () => {
    const rendered = renderAlertEmail({
      kind: "new-sender",
      policyDomain: "<script>alert(1)</script>.example",
      sourceIp: "192.0.2.14&x",
      messageCount: null,
      observationHours: null,
      previouslyObserved: null,
      ...links,
    });

    expect(rendered.html).not.toContain("<script>");
    expect(rendered.html).toContain("&lt;script&gt;");
    expect(rendered.html).toContain("192.0.2.14&amp;x");
  });

  it("maps a known event to its renderer without echoing hostile report detail", () => {
    const hostile = "<script>authentication-detail</script>";
    const rendered = renderAlertDispatchEmail(
      {
        tenantId: "default",
        ruleId: 1,
        ruleType: "failure-spike-delivery-health",
        eventKey: "known",
        policyDomain: "example.invalid",
        eventType: "authentication-failure-spike",
        severity: "warn",
        detail: JSON.stringify({
          baselineFailurePercent: 2,
          comparisonFailurePercent: 12,
          baselineDays: 7,
          responsibleSources: [hostile],
        }),
        delivery: "immediate",
        channelIds: ["primary"],
        dedupeWindowSeconds: 300,
      },
      links,
    );

    expect(rendered.subject).toContain("failure spike");
    expect(rendered.text).toContain("Current failure rate: 12%");
    expect(rendered.text).toContain("7-day baseline");
    expect(rendered.html).not.toContain(hostile);
    expect(rendered.html).not.toContain("authentication-detail");
  });

  it.each([
    [
      "new-sender",
      "new-sender",
      {
        sourceIp: "192.0.2.44",
        messageCount: 340,
        observationHours: 24,
        previouslyObserved: false,
        onboardingUrl: "/sources/192.0.2.44",
      },
      "192.0.2.44",
    ],
    [
      "aligned-pass-rate-regression",
      "compliance-regression",
      {
        baselineAlignedPercent: 96.1,
        comparisonAlignedPercent: 81.9,
        responsibleSources: ["192.0.2.45", "192.0.2.46"],
      },
      "192.0.2.45",
    ],
    [
      "dns-policy-downgrade",
      "policy-downgrade",
      {
        changes: [
          {
            recordKind: "dmarc",
            policyDowngrade: true,
            before: [{ state: "present", value: "v=DMARC1; p=reject" }],
            after: [{ state: "present", value: "v=DMARC1; p=none" }],
          },
        ],
      },
      "v=DMARC1; p=reject",
    ],
    [
      "authentication-failure-spike",
      "failure-spike",
      {
        baselineFailurePercent: 3.3,
        comparisonFailurePercent: 11.2,
        multiplier: 3.4,
        baselineDays: 14,
        mechanism: "Authentication",
        responsibleSources: ["192.0.2.47"],
      },
      "3.4×",
    ],
    [
      "tls-certificate-expired",
      "tls-delivery",
      {
        resultTypes: ["certificate-expired"],
        mxHosts: ["mx1.example.invalid"],
        failedSessions: 17,
        reportingSenders: 2,
      },
      "Failed sessions: 17",
    ],
  ] as const)(
    "maps %s to the designed %s template with typed event detail",
    (eventType, template, detail, evidence) => {
      const event = {
        tenantId: "default",
        ruleId: 8,
        ruleType: "real-shaped-rule",
        eventKey: null,
        policyDomain: "example.invalid",
        eventType,
        severity: eventType === "new-sender" ? ("warn" as const) : ("critical" as const),
        detail: JSON.stringify(detail),
        delivery: eventType === "new-sender" ? ("digest" as const) : ("immediate" as const),
        channelIds: ["primary"],
        dedupeWindowSeconds: 300,
      };
      const rendered = renderAlertDispatchEmail(event, links);

      expect(alertEmailTemplateKind(event)).toBe(template);
      expect(rendered.html).not.toContain("Info alert");
      expect(rendered.html).not.toContain("Event type:");
      expect(rendered.text).toContain(evidence);
      expect(rendered.text).toContain("https://app.example.invalid");
    },
  );

  it("uses the generic fallback for an unmapped event without blocking delivery detail", () => {
    const hostile = "raw report authentication detail must not leave the app";
    const rendered = renderAlertDispatchEmail(
      {
        tenantId: "default",
        ruleId: 1,
        ruleType: "future-rule",
        eventKey: null,
        policyDomain: null,
        eventType: "future-event",
        severity: "critical",
        detail: hostile,
        delivery: "immediate",
        channelIds: ["primary"],
        dedupeWindowSeconds: 0,
      },
      links,
    );

    expect(rendered.subject).toContain("future-event");
    expect(rendered.text).toContain("Severity: critical");
    expect(rendered.text).toContain("Scope: All monitored domains");
    expect(rendered.text).not.toContain(hostile);
    expect(rendered.html).not.toContain(hostile);
  });

  it("renders only the persisted no-report quiet-since timestamp and marks it unavailable when absent", () => {
    const event = {
      tenantId: "default",
      ruleId: 17,
      ruleType: "no-report",
      eventKey: "no-report",
      policyDomain: "example.invalid",
      eventType: "no-report",
      severity: "warn" as const,
      detail: JSON.stringify({
        lastQualifyingReceivedAt: "2026-08-20T10:11:12.000Z",
        ignored: "must not render",
      }),
      delivery: "digest" as const,
      channelIds: ["primary"],
      dedupeWindowSeconds: 300,
    };
    const rendered = renderAlertDispatchEmail(event, links);

    expect(alertEmailTemplateKind(event)).toBe("no-report");
    expect(rendered.text).toContain("example.invalid");
    expect(rendered.text).toContain("Quiet since: 2026-08-20T10:11:12.000Z");
    expect(rendered.text).not.toContain("must not render");

    const unavailable = renderAlertDispatchEmail({ ...event, detail: "{}" }, links);
    expect(unavailable.text).toContain("Quiet since: Unavailable");
  });

  it("renders a useful daily digest from snapshotted members without raw details", () => {
    const rendered = renderDailyDigestEmail(
      {
        digestId: "digest-1",
        channelId: "primary",
        periodStart: "2026-08-18T03:00:00.000Z",
        periodEnd: "2026-08-19T03:00:00.000Z",
        attemptNumber: 0,
        lastAttemptAt: null,
        lastOutcome: null,
        members: [
          {
            eventId: 1,
            ruleType: "failure-spike-delivery-health",
            policyDomain: "example.invalid",
            eventType: "authentication-failure-spike",
            severity: "warn",
            detail: "hostile raw report detail",
            createdAt: "2026-08-18T12:00:00.000Z",
          },
          {
            eventId: 2,
            ruleType: "ingest-pipeline-health",
            policyDomain: null,
            eventType: "ingest-pipeline-health",
            severity: "info",
            detail: null,
            createdAt: "2026-08-18T13:00:00.000Z",
          },
          {
            eventId: 3,
            ruleType: "no-report",
            policyDomain: "quiet.example.invalid",
            eventType: "no-report",
            severity: "warn",
            detail: JSON.stringify({ lastQualifyingReceivedAt: "2026-08-18T10:00:00.000Z" }),
            createdAt: "2026-08-18T14:00:00.000Z",
          },
        ],
      },
      links,
    );

    expect(rendered.subject).toContain("daily");
    expect(rendered.text).toContain("example.invalid");
    expect(rendered.text).toContain("Authentication failure spike");
    expect(rendered.text).toContain("Ingest pipeline health");
    expect(rendered.text).toContain("Quiet since: 2026-08-18T10:00:00.000Z");
    expect(rendered.text).not.toContain("hostile raw report detail");
    expect(rendered.text).not.toContain('{"');
  });
});
