import { describe, expect, it } from "vitest";

import {
  type AlertEmailInput,
  type AlertEmailTemplateKind,
  alertEmailLinks,
  alertEmailTemplateKind,
  renderAlertDispatchEmail,
  renderAlertEmail,
  renderDailyDigestEmail,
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
    kind: "no-report",
    policyDomain: "example.com",
    quietSince: "2026-08-18T10:00:00.000Z",
    ...links,
  },
  {
    kind: "incident",
    title: "Domain renewal due",
    step: "Check the renewal date.",
    severity: "warn",
    policyDomain: null,
    eventType: "registration-expiry-approaching",
    ...links,
  },
  {
    kind: "generic-alert",
    severity: "info",
    policyDomain: null,
    eventType: "synthetic-event",
    ...links,
  },
  {
    kind: "scheduled-export",
    policyDomain: "example.com",
    periodStart: "2026-08-18T00:00:00.000Z",
    periodEnd: "2026-08-19T00:00:00.000Z",
    downloads: [
      {
        label: "Formatted summary",
        filename: "summary.html",
        href: "https://app.example.invalid/api/v1/scheduled-exports/schedule-1/artifacts/summary-1",
      },
    ],
    summary: null,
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

const expectedTemplateKinds: readonly AlertEmailTemplateKind[] = [
  "compliance-regression",
  "new-sender",
  "policy-downgrade",
  "failure-spike",
  "tls-delivery",
  "no-report",
  "incident",
  "generic-alert",
  "scheduled-export",
  "daily-digest",
];

const parityFacts: Readonly<Record<AlertEmailTemplateKind, readonly string[]>> = {
  "compliance-regression": ["96.1%", "81.9%", "192.0.2.10"],
  "new-sender": ["192.0.2.12", "340", "Last 24 hours"],
  "policy-downgrade": ["v=DMARC1; p=reject", "v=DMARC1; p=none"],
  "failure-spike": ["SPF", "3.4×", "11.2%"],
  "tls-delivery": ["certificate-expired", "mx1.example.com", "17"],
  "no-report": ["Quiet since", "2026-08-18T10:00:00.000Z"],
  incident: ["Domain renewal due", "Check the renewal date."],
  "generic-alert": ["synthetic-event", "All monitored domains"],
  "scheduled-export": ["summary.html", "2026-08-18T00:00:00.000Z"],
  "daily-digest": ["New sender needs review", "2026-08-18T00:00:00.000Z"],
};

describe("TrustHeader email templates", () => {
  it("renders the synthetic channel test as a test in the subject, preview and both bodies", () => {
    const rendered = renderAlertDispatchEmail(
      {
        tenantId: "synthetic",
        ruleId: 1,
        ruleType: "channel-test",
        eventKey: null,
        policyDomain: null,
        eventType: "channel-test",
        severity: "info",
        detail: "Synthetic TrustHeader delivery channel test.",
        delivery: "immediate",
        channelIds: ["synthetic-email"],
        dedupeWindowSeconds: 0,
      },
      links,
    );
    expect(rendered.subject).toBe("TrustHeader email delivery channel test");
    expect(rendered.html.match(/This is a test of your email delivery channel/gu)).toHaveLength(2);
    for (const body of [rendered.html, rendered.text]) {
      expect(body).toContain("It is not an alert and no action is needed.");
      expect(body).not.toContain("Channel test requires review");
      expect(body).toContain(links.settingsHref);
      expect(body).toContain(links.surfaceHref);
    }
  });

  it("enumerates every existing alert, digest, and scheduled-export renderer", () => {
    expect(new Set(inputs.map((input) => input.kind))).toEqual(new Set(expectedTemplateKinds));
  });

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

  it.each(inputs)("carries the $kind facts in both HTML and plain text", (input) => {
    const rendered = renderAlertEmail(input);
    for (const fact of parityFacts[input.kind]) {
      expect(rendered.html).toContain(fact);
      expect(rendered.text).toContain(fact);
    }
  });

  it.each(inputs)("contains no remote asset or tracking-pixel markup for $kind", (input) => {
    const rendered = renderAlertEmail(input);
    expect(rendered.html).not.toMatch(/<(?:img|iframe|object|embed|video|audio|script)\b/iu);
    expect(rendered.html).not.toMatch(/\bsrc\s*=/iu);
    expect(rendered.html).not.toMatch(/\bbackground\s*=/iu);
    expect(rendered.html).not.toMatch(/url\s*\(/iu);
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

  it("marks missing scheduled-export period and artifact data as unavailable", () => {
    const rendered = renderAlertDispatchEmail(
      {
        tenantId: "default",
        ruleId: 1,
        ruleType: "scheduled-export",
        eventKey: null,
        policyDomain: null,
        eventType: "scheduled-export",
        severity: "info",
        detail: null,
        delivery: "immediate",
        channelIds: ["email-primary"],
        dedupeWindowSeconds: 0,
      },
      links,
    );

    expect(rendered.text).toContain("Period: [Unavailable, Unavailable)");
    expect(rendered.text).toContain("Downloads:\n- Unavailable");
    expect(rendered.text).not.toContain("Artifacts: 0");
    expect(rendered.html).toContain("Unavailable");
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
    expect(rendered.text).toContain(
      "Collection window: [2026-08-18T00:00:00.000Z, 2026-08-19T00:00:00.000Z)",
    );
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

  it("escapes hostile scheduled-export fields and neutralizes unsafe links", () => {
    const hostile = '<img src="https://tracker.example.invalid/pixel.gif">';
    const rendered = renderAlertEmail({
      kind: "scheduled-export",
      policyDomain: hostile,
      periodStart: null,
      periodEnd: null,
      summary: null,
      downloads: [
        {
          label: hostile,
          filename: hostile,
          href: "javascript:alert(1)",
        },
      ],
      surfaceHref: "javascript:alert(2)",
      settingsHref: "javascript:alert(3)",
    });

    expect(rendered.html).not.toContain(hostile);
    expect(rendered.html).not.toContain("javascript:");
    expect(rendered.html).toContain("&lt;img src=&quot;");
    expect(rendered.html).toMatch(/href="#"/u);
    expect(rendered.text).toContain("Unavailable");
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

  it("renders the existing scheduled-export notification with its download links", () => {
    const event = {
      tenantId: "default",
      ruleId: 1,
      ruleType: "scheduled-export",
      eventKey: null,
      policyDomain: null,
      eventType: "scheduled-export",
      severity: "info" as const,
      detail:
        "Scheduled export for 2026-08-01T09:00:00.000Z through 2026-08-02T09:00:00.000Z. Downloads: Formatted summary: summary.html: https://dashboard.example.invalid/api/v1/scheduled-exports/schedule-1/artifacts/summary-1, technical.md: technical.md: https://dashboard.example.invalid/api/v1/scheduled-exports/schedule-1/artifacts/technical-1",
      delivery: "immediate" as const,
      channelIds: ["email-primary"],
      dedupeWindowSeconds: 0,
    };
    const rendered = renderAlertDispatchEmail(event, links);

    expect(alertEmailTemplateKind(event)).toBe("scheduled-export");
    expect(rendered.subject).toContain("scheduled export");
    expect(rendered.html).toContain("summary.html");
    expect(rendered.html).toContain(
      'href="https://dashboard.example.invalid/api/v1/scheduled-exports/schedule-1/artifacts/summary-1"',
    );
    expect(rendered.text).toContain(
      "https://dashboard.example.invalid/api/v1/scheduled-exports/schedule-1/artifacts/technical-1",
    );
  });

  it.each([
    [
      "https://app.example.invalid/alerts?tab=history&policyDomain=other.example.invalid#history",
      "https://app.example.invalid/scheduled-exports",
    ],
    ["/alerts?tab=history", "/scheduled-exports"],
    ["//other.example.invalid/alerts", null],
    ["https://fixture:placeholder@app.example.invalid/alerts", null],
  ])(
    "aligns the scheduled export action with the application route from %s",
    (surfaceHref, expected) => {
      const rendered = renderAlertDispatchEmail(
        scheduledSummaryEvent(null, [
          {
            label: "Formatted summary",
            filename: "summary.html",
            href: "/api/v1/scheduled-exports/synthetic/artifacts/summary",
          },
        ]),
        { ...alertEmailLinks("https://app.example.invalid/alerts"), surfaceHref },
      );
      const action = /<a href="([^"]+)"[^>]*>Open scheduled exports &rarr;/u;
      expect(action.exec(rendered.html)?.[1]).toBe(expected ?? "#");
      expect(rendered.text.split("\n")).toContain(
        `Open scheduled exports: ${expected ?? "Unavailable"}`,
      );
      expect(rendered.text).toContain("Scope: example.invalid");
      expect(rendered.text).toContain("/api/v1/scheduled-exports/synthetic/artifacts/summary");
      expect(rendered.text).toContain(
        "Manage alert settings: https://app.example.invalid/alerts?tab=rules",
      );
    },
  );

  it("renders the structured periodic summary as escaped HTML and plain text", () => {
    const event = {
      tenantId: "default",
      ruleId: 1,
      ruleType: "scheduled-export",
      eventKey: null,
      policyDomain: "example.invalid",
      eventType: "scheduled-export",
      severity: "info" as const,
      detail: JSON.stringify({
        schema: "scheduled-export-summary-v1",
        periodStart: "2026-08-01T09:00:00.000Z",
        periodEnd: "2026-08-02T09:00:00.000Z",
        summary: {
          posture: "Action needed",
          messageCount: 100,
          alignedPassRate: 90,
          reportCount: 4,
          previousMessageCount: 80,
          previousAlignedPassRate: 95,
          previousReportCount: 3,
          attentionItemCount: 6,
          attentionItemsOmitted: 5,
          attentionItems: [
            {
              title: '<img src=x onerror="alert(1)">',
              policyDomain: "example.invalid",
              detail: "Review <policy> & alignment.",
            },
          ],
        },
        downloads: [
          {
            label: "Formatted summary",
            filename: "summary.html",
            href: "https://dashboard.example.invalid/api/v1/scheduled-exports/schedule-1/artifacts/summary-1",
          },
        ],
      }),
      delivery: "immediate" as const,
      channelIds: ["email-primary"],
      dedupeWindowSeconds: 0,
    };

    const rendered = renderAlertDispatchEmail(event, links);

    expect(rendered.subject).toContain("periodic summary");
    expect(rendered.html).toContain("Action needed");
    expect(rendered.html).toContain("25% higher");
    expect(rendered.html).toContain("5 percentage points lower");
    expect(rendered.html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(rendered.html).not.toContain('<img src=x onerror="alert(1)">');
    expect(rendered.text).toContain("Messages observed: 100");
    expect(rendered.text).toContain("Aligned pass rate: 90%");
    expect(rendered.text).toContain("Previous-period reports: 33.3% higher (3 to 4 reports)");
    expect(rendered.text).toContain("Needs attention:");
    expect(rendered.text).toContain("5 additional items were omitted");
    expect(rendered.text).toContain("https://app.example.invalid/");
  });

  it("does not report zero issues when all positive-count issue details are omitted", () => {
    const rendered = renderAlertDispatchEmail(
      scheduledSummaryEvent({
        posture: "Action needed",
        messageCount: 4,
        alignedPassRate: 75,
        reportCount: 1,
        previousMessageCount: 4,
        previousAlignedPassRate: 75,
        previousReportCount: 1,
        attentionItemCount: 1,
        attentionItemsOmitted: 1,
        attentionItems: [],
      }),
      links,
    );

    expect(rendered.html).toContain("Issue details were omitted");
    expect(rendered.text).toContain("- Issue details were omitted.");
    expect(rendered.text).not.toContain("No open issues were recorded");
  });

  it("rejects nullable required attention counts instead of coercing them", () => {
    const rendered = renderAlertDispatchEmail(
      scheduledSummaryEvent({
        posture: "Action needed",
        messageCount: 4,
        alignedPassRate: 75,
        reportCount: 1,
        previousMessageCount: 4,
        previousAlignedPassRate: 75,
        previousReportCount: 1,
        attentionItemCount: null,
        attentionItemsOmitted: null,
        attentionItems: [],
      }),
      links,
    );

    expect(rendered.text).toContain("Summary: Unavailable");
    expect(rendered.text).not.toContain("Posture: Action needed");
  });

  it("rejects blank structured download labels and filenames", () => {
    const rendered = renderAlertDispatchEmail(
      scheduledSummaryEvent(null, [
        {
          label: "   ",
          filename: "summary.html",
          href: "https://app.example.invalid/api/v1/scheduled-exports/schedule-1/artifacts/summary-1",
        },
      ]),
      links,
    );

    expect(rendered.text).toContain("Downloads:\n- Unavailable");
    expect(rendered.text).not.toContain("summary.html");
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

  it("aligns the daily digest action with unfiltered alert history and keeps scoped findings", () => {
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
      alertEmailLinks("https://app.example.invalid/alerts"),
    );

    const history = "https://app.example.invalid/alerts?tab=history";
    const action = /<a href="([^"]+)"[^>]*>Review alert history &rarr;/u;
    expect(action.exec(rendered.html)?.[1]).toBe(history);
    expect(rendered.text.split("\n")).toContain(`Review alert history: ${history}`);
    const finding = (title: string) =>
      rendered.text.split("\n").find((line) => line.includes(title));
    expect(finding("Authentication failure spike")).toMatch(
      /\(https:\/\/app\.example\.invalid\/alerts\?tab=history&policyDomain=example\.invalid\)$/u,
    );
    expect(rendered.html).toContain(`href="${history}&amp;policyDomain=example.invalid"`);
    expect(finding("Ingest pipeline health")).toMatch(
      /\(https:\/\/app\.example\.invalid\/alerts\?tab=history\)$/u,
    );
    expect(rendered.text).toContain(
      "Manage alert settings: https://app.example.invalid/alerts?tab=rules",
    );
    expect(rendered.subject).toContain("daily");
    expect(rendered.text).toContain("example.invalid");
    expect(rendered.text).toContain("Authentication failure spike");
    expect(rendered.text).toContain("Ingest pipeline health");
    expect(rendered.text).toContain("Quiet since: 2026-08-18T10:00:00.000Z");
    expect(rendered.text).not.toContain("hostile raw report detail");
    expect(rendered.text).not.toContain('{"');
  });

  it("describes daily digest included-finding domains, collection window, and carried-forward findings", () => {
    // Models a channel monitoring two domains where only alpha.example.invalid has findings,
    // including one carried forward from before periodStart.
    const rendered = renderDailyDigestEmail(
      {
        digestId: "digest-carried",
        channelId: "primary",
        periodStart: "2026-08-18T03:00:00.000Z",
        periodEnd: "2026-08-19T03:00:00.000Z",
        attemptNumber: 1,
        lastAttemptAt: "2026-08-18T03:05:00.000Z",
        lastOutcome: "retryable-failure",
        members: [
          {
            eventId: 11,
            ruleType: "failure-spike-delivery-health",
            policyDomain: "alpha.example.invalid",
            eventType: "authentication-failure-spike",
            severity: "warn",
            detail: null,
            createdAt: "2026-08-17T18:00:00.000Z",
          },
          {
            eventId: 12,
            ruleType: "no-report",
            policyDomain: "alpha.example.invalid",
            eventType: "no-report",
            severity: "warn",
            detail: JSON.stringify({ lastQualifyingReceivedAt: "2026-08-18T10:00:00.000Z" }),
            createdAt: "2026-08-18T14:00:00.000Z",
          },
        ],
      },
      links,
    );

    const preheader = /<div[^>]*>([^<]*)<\/div>/u.exec(rendered.html)?.[1] ?? "";
    expect(preheader).toMatch(/domain with included findings/iu);
    expect(preheader).not.toContain("monitored domain");
    expect(rendered.text).toContain(
      "Collection window: [2026-08-18T03:00:00.000Z, 2026-08-19T03:00:00.000Z)",
    );
    for (const body of [rendered.html, rendered.text]) {
      expect(body).toMatch(/domains? with included findings/iu);
      expect(body).toMatch(/collection window/iu);
      expect(body).toMatch(/carried forward from earlier failed deliveries/iu);
      expect(body).not.toContain("1 monitored domain");
      expect(body).not.toContain("snapshotted membership");
      expect(body).not.toContain("half-open period");
      expect(body).toContain("alpha.example.invalid");
      expect(body).toContain("Authentication failure spike");
      expect(body).toContain("Quiet since: 2026-08-18T10:00:00.000Z");
    }
  });

  it("describes daily digest null-domain findings without implying domain monitoring is off", () => {
    const rendered = renderDailyDigestEmail(
      {
        digestId: "digest-channel-wide",
        channelId: "primary",
        periodStart: "2026-08-18T03:00:00.000Z",
        periodEnd: "2026-08-19T03:00:00.000Z",
        attemptNumber: 0,
        lastAttemptAt: null,
        lastOutcome: null,
        members: [
          {
            eventId: 21,
            ruleType: "ingest-pipeline-health",
            policyDomain: null,
            eventType: "ingest-pipeline-health",
            severity: "info",
            detail: null,
            createdAt: "2026-08-18T13:00:00.000Z",
          },
        ],
      },
      links,
    );

    const preheader = /<div[^>]*>([^<]*)<\/div>/u.exec(rendered.html)?.[1] ?? "";
    expect(preheader).toMatch(/domains with included findings/iu);
    expect(preheader).not.toContain("0 monitored domains");
    expect(rendered.text).toContain(
      "Collection window: [2026-08-18T03:00:00.000Z, 2026-08-19T03:00:00.000Z)",
    );
    for (const body of [rendered.html, rendered.text]) {
      expect(body).toMatch(/domains with included findings/iu);
      expect(body).toMatch(/no named domains/iu);
      expect(body).toMatch(/channel-wide/iu);
      expect(body).toMatch(/monitoring remains active/iu);
      expect(body).toMatch(/collection window/iu);
      expect(body).toContain("Ingest pipeline health");
      expect(body).toContain("All monitored domains");
      expect(body).not.toContain("No monitored domains were in this delivery channel snapshot");
      expect(body).not.toContain("No monitored domains in the delivery channel snapshot");
      expect(body).not.toContain("0 monitored domains");
    }
  });

  it("renders the TrustHeader T monogram instead of the stale L glyph", () => {
    const sample = inputs[0];
    if (sample === undefined) throw new Error("email template fixture missing");
    const rendered = renderAlertEmail(sample);
    expect(rendered.html).toContain(">T</td>");
    expect(rendered.html).not.toContain(">L</td>");
  });

  it("respects warn vs critical severity tone in TLS delivery emails", () => {
    const warnEvent = {
      tenantId: "default",
      ruleId: 8,
      ruleType: "failure-spike-delivery-health",
      eventKey: null,
      policyDomain: "example.invalid",
      eventType: "tls-delivery-failure",
      severity: "warn" as const,
      detail: JSON.stringify({
        resultTypes: ["starttls-not-supported"],
        mxHosts: ["mx1.example.invalid"],
        failedSessions: 5,
        reportingSenders: 1,
      }),
      delivery: "digest" as const,
      channelIds: ["primary"],
      dedupeWindowSeconds: 300,
    };
    const warnRendered = renderAlertDispatchEmail(warnEvent, links);
    expect(warnRendered.html).toContain("#f8eace");
    expect(warnRendered.html).toContain("#905e00");
    expect(warnRendered.html).not.toContain("#fbe2df");

    const criticalRendered = renderAlertDispatchEmail(
      {
        ...warnEvent,
        eventType: "tls-certificate-expired",
        severity: "critical",
        detail: JSON.stringify({
          resultTypes: ["certificate-expired"],
          mxHosts: ["mx1.example.invalid"],
          failedSessions: 5,
          reportingSenders: 1,
        }),
      },
      links,
    );
    expect(criticalRendered.html).toContain("#fbe2df");
    expect(criticalRendered.html).toContain("#c21725");
  });

  it("populates trustheaderInitiated cleanly for unattributed dns-drift policy downgrades", () => {
    const rendered = renderAlertDispatchEmail(
      {
        tenantId: "default",
        ruleId: 3,
        ruleType: "dns-drift-policy-downgrade",
        eventKey: "dns-drift-policy-downgrade:example.invalid:snap-2",
        policyDomain: "example.invalid",
        eventType: "dns-policy-downgrade",
        severity: "critical",
        detail: JSON.stringify({
          changes: [
            {
              recordKind: "dmarc",
              policyDowngrade: true,
              before: [{ state: "present", value: "v=DMARC1; p=reject" }],
              after: [{ state: "absent", value: null }],
            },
          ],
        }),
        delivery: "immediate",
        channelIds: ["primary"],
        dedupeWindowSeconds: 300,
      },
      links,
    );
    expect(rendered.text).toContain(
      "No TrustHeader-initiated change is recorded for this observation.",
    );
    expect(rendered.text).not.toContain(
      "Whether TrustHeader initiated this change is unavailable.",
    );
  });

  it("uses a fluid 600px-capped shell with MSO 600px fallback, mobile media rules, and dark-mode styles", () => {
    const sample = inputs[0];
    if (sample === undefined) throw new Error("email template fixture missing");
    const rendered = renderAlertEmail(sample);

    expect(rendered.html).toContain('<meta name="color-scheme" content="light dark">');
    expect(rendered.html).toContain('<meta name="supported-color-schemes" content="light dark">');
    expect(rendered.html).toMatch(/<!--\[if mso\]>[\s\S]*width="600"[\s\S]*<!\[endif\]-->/u);
    expect(rendered.html).toMatch(
      /class="email-card"[^>]*width="100%"[^>]*style="[^"]*width:100%;max-width:600px;/u,
    );
    expect(rendered.html).toContain("@media only screen and (max-width: 600px)");
    expect(rendered.html).toContain("@media (prefers-color-scheme: dark)");
    expect(rendered.html).toContain(".email-canvas");
    expect(rendered.html).toContain(".email-card");
    expect(rendered.html).toContain(".email-badge-critical");
    expect(rendered.html).toContain("#f9f6f2");
    expect(rendered.html).toContain("#ece2ff");
    expect(rendered.html).toContain("#7b50b9");
    expect(rendered.html).toContain("#00764d");
  });

  it("formats UTC timestamps without bracketed intervals across no-report, export, and digest emails", () => {
    const noReport = renderAlertEmail({
      kind: "no-report",
      policyDomain: "example.com",
      quietSince: "2026-08-20T10:11:12.000Z",
      ...links,
    });
    for (const body of [noReport.html, noReport.text]) {
      expect(body).toContain("20 Aug 2026, 10:11:12 UTC");
      expect(body).not.toContain("2026-08-20T10:11:12.000Z");
    }

    const scheduled = renderAlertEmail({
      kind: "scheduled-export",
      policyDomain: "example.com",
      periodStart: "2026-08-18T00:00:00.000Z",
      periodEnd: "2026-08-19T00:00:00.000Z",
      downloads: [],
      summary: null,
      ...links,
    });
    for (const body of [scheduled.html, scheduled.text]) {
      expect(body).toContain("18 Aug 2026, 00:00 UTC to 19 Aug 2026, 00:00 UTC");
      expect(body).not.toContain("[2026-08-18");
      expect(body).not.toContain("2026-08-18T00:00:00.000Z");
    }

    const unavailableExport = renderAlertEmail({
      kind: "scheduled-export",
      policyDomain: "example.com",
      periodStart: null,
      periodEnd: null,
      downloads: null,
      summary: null,
      ...links,
    });
    expect(unavailableExport.text).toContain("Period: Unavailable");
    expect(unavailableExport.text).not.toContain("[Unavailable");

    const digest = renderDailyDigestEmail(
      {
        digestId: "digest-readable-utc",
        channelId: "primary",
        periodStart: "2026-08-18T03:00:00.000Z",
        periodEnd: "2026-08-19T03:00:00.000Z",
        attemptNumber: 0,
        lastAttemptAt: null,
        lastOutcome: null,
        members: [
          {
            eventId: 1,
            ruleType: "no-report",
            policyDomain: "example.invalid",
            eventType: "no-report",
            severity: "warn",
            detail: JSON.stringify({ lastQualifyingReceivedAt: "2026-08-18T10:00:00.000Z" }),
            createdAt: "2026-08-18T14:00:00.000Z",
          },
        ],
      },
      links,
    );
    for (const body of [digest.html, digest.text]) {
      expect(body).toContain("Collection window: 18 Aug 2026, 03:00 UTC to 19 Aug 2026, 03:00 UTC");
      expect(body).toContain("Quiet since: 18 Aug 2026, 10:00 UTC");
      expect(body).not.toContain("2026-08-18T03:00:00.000Z");
      expect(body).not.toContain("[18 Aug");
      expect(body).toContain("domains with included findings");
      expect(body).toContain("carried forward from earlier failed deliveries");
    }
  });

  it("uses singular and plural nouns accurately across alert, export, and digest templates", () => {
    const sender = renderAlertEmail({
      kind: "new-sender",
      policyDomain: "example.com",
      sourceIp: "192.0.2.20",
      messageCount: 1,
      observationHours: 1,
      previouslyObserved: false,
      ...links,
    });
    expect(sender.html).toContain("Last 1 hour");
    expect(sender.text).toContain("Period: Last 1 hour");
    expect(sender.html).not.toContain("1 hours");
    expect(sender.text).not.toContain("1 hours");

    const regression = renderAlertEmail({
      kind: "compliance-regression",
      policyDomain: "example.com",
      previousAlignedPercent: 95,
      currentAlignedPercent: 80,
      responsibleSources: ["192.0.2.10"],
      ...links,
    });
    expect(regression.html).toContain("Source responsible");
    expect(regression.html).not.toContain("Sources responsible");
    expect(regression.text).toContain("Source responsible: 1");

    const scheduled = renderAlertDispatchEmail(
      scheduledSummaryEvent({
        posture: "Action needed",
        messageCount: 1,
        alignedPassRate: 90,
        reportCount: 1,
        previousMessageCount: 2,
        previousAlignedPassRate: 91,
        previousReportCount: 1,
        attentionItemCount: 0,
        attentionItemsOmitted: 0,
        attentionItems: [],
      }),
      links,
    );
    for (const body of [scheduled.html, scheduled.text]) {
      expect(body).toContain("50% lower (2 to 1 message)");
      expect(body).toContain("Unchanged at 1 report");
      expect(body).toContain("1 percentage point lower");
      expect(body).not.toContain("1 messages");
      expect(body).not.toContain("1 reports");
      expect(body).not.toContain("1 percentage points");
    }

    const digest = renderDailyDigestEmail(
      {
        digestId: "digest-plural-warnings",
        channelId: "primary",
        periodStart: "2026-08-18T00:00:00.000Z",
        periodEnd: "2026-08-19T00:00:00.000Z",
        attemptNumber: 0,
        lastAttemptAt: null,
        lastOutcome: null,
        members: [
          {
            eventId: 1,
            ruleType: "no-report",
            policyDomain: "alpha.example.invalid",
            eventType: "no-report",
            severity: "warn",
            detail: null,
            createdAt: "2026-08-18T10:00:00.000Z",
          },
          {
            eventId: 2,
            ruleType: "failure-spike-delivery-health",
            policyDomain: "alpha.example.invalid",
            eventType: "authentication-failure-spike",
            severity: "warn",
            detail: null,
            createdAt: "2026-08-18T11:00:00.000Z",
          },
        ],
      },
      links,
    );
    for (const body of [digest.html, digest.text]) {
      expect(body).toContain("2 warnings");
      expect(body).not.toMatch(/\b2 warning\b/u);
    }
  });
});

function scheduledSummaryEvent(
  summary: Record<string, unknown> | null,
  downloads: readonly Record<string, unknown>[] = [],
) {
  return {
    tenantId: "default",
    ruleId: 1,
    ruleType: "scheduled-export",
    eventKey: null,
    policyDomain: "example.invalid",
    eventType: "scheduled-export",
    severity: "info" as const,
    detail: JSON.stringify({
      schema: "scheduled-export-summary-v1",
      periodStart: "2026-08-01T09:00:00.000Z",
      periodEnd: "2026-08-02T09:00:00.000Z",
      summary,
      downloads,
    }),
    delivery: "immediate" as const,
    channelIds: ["email-primary"],
    dedupeWindowSeconds: 0,
  };
}

it("gives incident-specific guidance in email and both chat channels", async () => {
  const { renderSlackAlert } = await import("../../src/alerting/channels/slack");
  const { renderTeamsAlert } = await import("../../src/alerting/channels/teams");
  for (const eventType of [
    "lockdown-record-drift",
    "lockdown-sending-observed",
    "dependency-failure",
    "registration-change",
    "registration-expiry-approaching",
    "inbound-spoof-observed",
    "lookalike-correspondent-observed",
    "first-contact-surge",
    "correspondent-posture-regression",
    "dns-record-drift",
    "assessment-score-regression",
    "unknown-payload-volume-spike",
    "ingest-pipeline-quiet",
    "dkim-selector-lifecycle",
    "dkim-key-age",
    "dkim-weak-key",
    "mx-tls-expiry",
    "spf-budget-exhausted",
    "reply-to-mismatch",
  ]) {
    const event = {
      tenantId: "default",
      ruleId: 1,
      ruleType: eventType,
      eventKey: null,
      policyDomain: "example.invalid",
      eventType,
      severity: "warn",
      detail: "private-content",
      delivery: "immediate",
      channelIds: ["primary"],
      dedupeWindowSeconds: 0,
    } as const;
    expect(alertEmailTemplateKind(event), eventType).not.toBe("generic-alert");
    if (eventType === "mx-tls-expiry") {
      const warning = { ...event, detail: JSON.stringify({ window: 14, host: "private-content" }) };
      for (const output of [
        renderAlertDispatchEmail(warning, links).text,
        JSON.stringify(renderSlackAlert(warning, links.surfaceHref)),
        JSON.stringify(renderTeamsAlert(warning, links.surfaceHref)),
      ]) {
        expect(output).toContain("within 14 days");
        expect(output).not.toContain("private-content");
      }
    }
    const email = renderAlertDispatchEmail(event, links);
    for (const output of [
      email.text,
      email.html,
      JSON.stringify(renderSlackAlert(event, links.surfaceHref)),
      JSON.stringify(renderTeamsAlert(event, links.surfaceHref)),
    ]) {
      expect(output).toContain("Next step");
      expect(output).not.toContain("private-content");
    }
  }
});
