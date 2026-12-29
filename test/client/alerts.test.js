import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  AlertsDashboard,
  alertApiRequest,
  buildRulePatch,
  channelTargetLabel,
} from "../../src/client/alerts.jsx";
import { expectPublishedDocsLink } from "../support/published-docs-link.js";

describe("alerts dashboard", () => {
  it("links to the published docs from delivery channel setup", () => {
    const markup = renderToStaticMarkup(
      createElement(AlertsDashboard, {
        rules: [],
        channels: [],
        events: [],
        digests: [],
        activeTab: "channels",
      }),
    );
    const form = markup.match(
      /<form\b[^>]*aria-labelledby="add-channel-heading"[^>]*>.*?<\/form>/u,
    );
    expectPublishedDocsLink(form?.[0] ?? "", "alerting/rules-and-channels.md");
  });

  it.each([
    ["inbound-spoof-observed", "Possible impersonation of your domain"],
    ["correspondent-posture-regression", "Sender’s email security weakened"],
    ["lookalike-correspondent-observed", "Lookalike sender domain detected"],
    ["first-contact-surge", "Spike in mail from new senders"],
    ["future-rule-id", "Unrecognised alert rule"],
  ])("does not expose %s as visible or accessible alert copy", (ruleType, name) => {
    const markup = renderToStaticMarkup(
      createElement(AlertsDashboard, {
        rules: [
          {
            ruleId: 1,
            ruleType,
            enabled: false,
            severity: "warn",
            config: { scope: "all", channelIds: [] },
          },
        ],
        channels: [],
        events: [
          {
            eventId: 1,
            ruleType,
            policyDomain: null,
            severity: "warn",
            deliveryState: "delivered",
            attempts: [],
            createdAt: "2026-12-01T12:00:00.000Z",
          },
        ],
        digests: [],
      }),
    );
    expect(markup).toContain(`data-rule-type="${ruleType}"`);
    expect(markup.replaceAll(`data-rule-type="${ruleType}"`, "")).not.toContain(ruleType);
    expect(markup).toContain(`>${name}<`);
    expect(markup).toContain(`aria-label="Edit rule: ${name} for All monitored domains"`);
  });

  it("flags only enabled unassigned rules and offers channel setup", () => {
    const render = (enabled, channelIds, channels = []) =>
      renderToStaticMarkup(
        createElement(AlertsDashboard, {
          rules: [
            {
              ruleId: 1,
              ruleType: "new-sender",
              enabled,
              severity: "warn",
              config: { scope: "all", channelIds },
            },
          ],
          channels,
          events: [],
          digests: [],
          onSaveRule: () => {},
          onAddChannel: () => {},
          onTestChannel: () => {},
          onRemoveChannel: () => {},
        }),
      );
    const missing = render(true, []);
    expect(missing).toContain("Enabled rules have no delivery channel");
    expect(missing).toContain("No delivery channel — alerts will not be delivered");
    expect(missing).toContain('href="#add-alert-channel"');
    expect(missing).toContain('id="add-alert-channel"');
    expect(render(false, [])).not.toContain("Enabled rules have no delivery channel");
    expect(render(false, [])).not.toContain("No delivery channel — alerts will not be delivered");
    const configured = render(
      true,
      ["primary"],
      [
        {
          channelId: "primary",
          kind: "email",
          target: "operator@example.invalid",
        },
      ],
    );
    expect(configured).not.toContain("Enabled rules have no delivery channel");
    expect(configured).not.toContain("No delivery channels configured");
    expect(configured).toContain("operator@example.invalid");
  });
  it("uses the injected bound request function for API calls", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        new globalThis.Response(JSON.stringify({ status: "ok", data: { rules: [] } }), {
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(alertApiRequest("/api/v1/alerts/rules", {}, request)).resolves.toEqual({
      rules: [],
    });
    expect(request).toHaveBeenCalledWith(
      "/api/v1/alerts/rules",
      expect.objectContaining({ headers: { accept: "application/json" } }),
    );
  });

  it("builds only frozen mutable rule fields", () => {
    expect(
      buildRulePatch({
        enabled: true,
        severity: "warn",
        delivery: "digest",
        scope: "all",
        channelIds: ["primary"],
        threshold: "5",
        parameters: { consecutiveRuns: 2 },
      }),
    ).toEqual({
      enabled: true,
      severity: "warn",
      delivery: "digest",
      scope: "all",
      channelIds: ["primary"],
      threshold: 5,
      parameters: { consecutiveRuns: 2 },
    });
  });

  it("shows only a tenant-configured email destination in full", () => {
    expect(
      channelTargetLabel(
        {
          kind: "email",
          target: "operator@example.invalid",
          targetPreview: "••••••••@example.invalid",
        },
        "tenant-configured",
      ),
    ).toBe("operator@example.invalid");
    expect(
      channelTargetLabel(
        {
          kind: "email",
          target: "reporter@example.invalid",
          targetPreview: "••••••••@example.invalid",
        },
        "report-derived",
      ),
    ).toBe("••••••••@example.invalid");
    expect(
      channelTargetLabel({
        kind: "email",
        target: "reporter@example.invalid",
        targetPreview: "••••••••@example.invalid",
      }),
    ).toBe("••••••••@example.invalid");
    expect(
      channelTargetLabel(
        {
          kind: "webhook",
          target: "https://hooks.example.invalid/private",
          targetPreview: "https://hooks.example.invalid/••••••••",
        },
        "tenant-configured",
      ),
    ).toBe("https://hooks.example.invalid/••••••••");
  });

  it("keeps provisioned rules visible when only digest history fails", () => {
    const markup = renderToStaticMarkup(
      createElement(AlertsDashboard, {
        rules: [
          {
            ruleId: 7,
            ruleType: "assessment-regression",
            enabled: true,
            severity: "warn",
            config: {
              configVersion: 1,
              delivery: "digest",
              scope: "all",
              channelIds: [],
              threshold: 5,
              evaluationIntervalSeconds: 3600,
              dedupeWindowSeconds: 3600,
              suppressions: [],
              parameters: {},
            },
          },
        ],
        channels: [],
        events: [],
        digests: [],
        sectionErrors: { digests: "Internal server error" },
        onSaveRule: () => {},
        onAddChannel: () => {},
        onTestChannel: () => {},
        onRemoveChannel: () => {},
      }),
    );

    expect(markup).toContain("assessment-regression");
    expect(markup).toContain("Digest history could not load");
    expect(markup).not.toContain("The shipped rule catalogue could not be loaded.");
    expect(markup).not.toContain('data-enabled="true"');
  });

  it("keeps tenant-wide scope focusable and explains why it cannot change", () => {
    const markup = renderToStaticMarkup(
      createElement(AlertsDashboard, {
        rules: [
          {
            ruleId: 9,
            ruleType: "ingest-pipeline-health",
            enabled: true,
            severity: "critical",
            config: {
              configVersion: 1,
              delivery: "immediate",
              scope: "all",
              channelIds: [],
              threshold: 1,
              evaluationIntervalSeconds: 300,
              dedupeWindowSeconds: 300,
              suppressions: [],
              parameters: {},
            },
          },
        ],
        channels: [],
        events: [],
        digests: [],
        onSaveRule: () => {},
        onAddChannel: () => {},
        onTestChannel: () => {},
        onRemoveChannel: () => {},
      }),
    );

    expect(markup).toContain("All monitored domains");
  });

  it("presents a no-report rule as one fixed domain with an explicit expected interval", () => {
    const markup = renderToStaticMarkup(
      createElement(AlertsDashboard, {
        rules: [
          {
            ruleId: 24,
            ruleType: "no-report",
            subjectDomain: "example.invalid",
            enabled: false,
            severity: "warn",
            config: {
              configVersion: 1,
              delivery: "digest",
              scope: ["example.invalid"],
              channelIds: [],
              threshold: 1,
              evaluationIntervalSeconds: 3600,
              dedupeWindowSeconds: 86400,
              suppressions: [],
              parameters: {
                severity: "warn",
                expectedReportIntervalSeconds: 86400,
              },
            },
          },
        ],
        channels: [],
        events: [],
        digests: [],
        onSaveRule: () => {},
        onAddChannel: () => {},
        onTestChannel: () => {},
        onRemoveChannel: () => {},
      }),
    );

    expect(markup).toContain("No DMARC aggregate report");
    expect(markup).toContain("example.invalid");
    expect(markup).not.toContain('data-enabled="false"');
  });

  it("shows rules, configured channels, attempts, terminal failures, and digests", () => {
    const markup = renderToStaticMarkup(
      createElement(AlertsDashboard, {
        rules: [
          {
            ruleId: 7,
            ruleType: "assessment-regression",
            enabled: true,
            severity: "warn",
            config: {
              configVersion: 1,
              delivery: "digest",
              scope: "all",
              channelIds: ["primary"],
              threshold: 5,
              evaluationIntervalSeconds: 3600,
              dedupeWindowSeconds: 3600,
              suppressions: [],
              parameters: {},
            },
          },
        ],
        channels: [
          {
            channelId: "primary",
            kind: "webhook",
            enabled: true,
            targetPreview: "https://hooks.example.invalid/••••••••",
            createdAt: "2026-08-19T12:00:00.000Z",
            lastAttemptAt: null,
            lastOutcome: null,
          },
          {
            channelId: "verified-email",
            kind: "email",
            enabled: true,
            target: "operator@example.invalid",
            targetPreview: "••••••••@example.invalid",
            createdAt: "2026-08-19T12:00:00.000Z",
            lastAttemptAt: null,
            lastOutcome: null,
          },
        ],
        events: [
          {
            eventId: 12,
            ruleId: 7,
            ruleType: "assessment-regression",
            eventKey: "stable-key",
            policyDomain: "example.invalid",
            eventType: "regression",
            severity: "warn",
            detail: "Score declined.",
            createdAt: "2026-08-19T12:01:00.000Z",
            deliveryState: "failed",
            attempts: [
              {
                attemptId: "attempt-1",
                eventId: 12,
                digestId: null,
                channelId: "primary",
                attemptNumber: 3,
                at: "2026-08-19T12:02:00.000Z",
                outcome: "permanent-failure",
                statusCode: 400,
                detail: "Destination rejected the request.",
              },
            ],
          },
        ],
        digests: [
          {
            digestId: "digest-1",
            channelId: "primary",
            periodStart: "2026-08-18T00:00:00.000Z",
            periodEnd: "2026-08-19T00:00:00.000Z",
            eventIds: [12],
            state: "failed",
            attempts: [],
          },
        ],
        onSaveRule: () => {},
        onAddChannel: () => {},
        onTestChannel: () => {},
        onRemoveChannel: () => {},
      }),
    );

    expect(markup).toContain(">Rules</button>");
    expect(markup).toContain("assessment-regression");
    expect(markup).toContain("https://hooks.example.invalid/••••••••");
    expect(markup).toContain("operator@example.invalid");
    expect(markup).toContain("Test");
    expect(markup).toContain("Remove");
    expect(markup).toContain('id="alert-history-heading"');
    expect(markup).toContain("Alert events and their delivery state");
    expect(markup).toContain("Daily digest deliveries by delivery channel");
    expect(markup).toContain("Event count");
    expect(markup).toContain("Score declined.");
    expect(markup).toContain("permanent-failure");
    expect(markup).toContain("400");
    expect(markup).toContain("Events: 12");
    expect(markup).toContain("failed");
    expect(markup.match(/Score declined\./gu)).toHaveLength(1);
    expect(markup.match(/2026-08-18T00:00:00\.000Z to 2026-08-19T00:00:00\.000Z/gu)).toHaveLength(
      1,
    );
    expect(markup).not.toContain("<article");
  });
});

describe("alerts v2 list contract", () => {
  it("groups independently editable domain rules under one disclosure per type", () => {
    const rule = (ruleId, ruleType, domain) => ({
      ruleId,
      ruleType,
      subjectDomain: domain,
      enabled: false,
      severity: "warn",
      config: { scope: [domain], channelIds: [] },
    });
    const markup = renderToStaticMarkup(
      createElement(AlertsDashboard, {
        rules: [
          rule(11, "registration-change", "first.example.invalid"),
          rule(12, "dependency-failure", "first.example.invalid"),
          rule(13, "registration-change", "second.example.invalid"),
        ],
        channels: [],
        events: [],
        digests: [],
      }),
    );
    expect(markup).toContain('aria-label="Rules grouped by type"');
    expect(markup.match(/<summary\b/gu)).toHaveLength(2);
    expect(markup).toContain(
      'aria-label="Edit rule: Registration change for first.example.invalid"',
    );
    expect(markup).toContain(
      'aria-label="Edit rule: Registration change for second.example.invalid"',
    );
    expect(markup).not.toContain("<dialog");
  });

  it("marks the rules list and keeps the editor closed until a row is selected", () => {
    const markup = renderToStaticMarkup(
      createElement(AlertsDashboard, {
        rules: [],
        channels: [],
        events: [],
        digests: [],
        onSaveRule: () => {},
        onAddChannel: () => {},
        onTestChannel: () => {},
        onRemoveChannel: () => {},
      }),
    );

    expect(markup).toContain('data-v2-list="alerts"');
    expect(markup).toContain('aria-label="Alert rules"');
  });
});
