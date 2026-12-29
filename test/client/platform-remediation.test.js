import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  hasRetainedDmarcFailure,
  PlatformRemediationPanel,
} from "../../src/client/source-surface.jsx";
import {
  PLATFORM_REMEDIATIONS,
  platformRemediationForEntity,
} from "../../src/reference-data/platform-remediation.ts";

describe("platform-specific source remediation", () => {
  it("covers every platform in the source attribution catalogue with official provenance", () => {
    expect(Object.keys(PLATFORM_REMEDIATIONS).sort()).toEqual([
      "amazon-ses",
      "brevo",
      "google-workspace",
      "mailchimp",
      "mailerlite",
      "mailgun",
      "microsoft-365",
      "mimecast",
      "postmark",
      "sendgrid",
    ]);
    for (const remediation of Object.values(PLATFORM_REMEDIATIONS)) {
      expect(remediation.spf.steps.length).toBeGreaterThan(0);
      expect(remediation.dkim.steps.length).toBeGreaterThan(0);
      expect(remediation.alignment).toContain("Verify");
      expect(remediation.sources.length).toBeGreaterThanOrEqual(2);
      expect(
        remediation.sources.every((source) => /^\d{4}-\d{2}-\d{2}$/u.test(source.verifiedAt)),
      ).toBe(true);
      expect(remediation.sources.every((source) => source.url.startsWith("https://"))).toBe(true);
    }
  });

  it("resolves only strong catalogue attribution and keeps unknown attribution honest", () => {
    expect(
      platformRemediationForEntity(entity({ key: "catalogue:google-workspace" })),
    ).toMatchObject({ kind: "known", platformKey: "google-workspace", name: "Google Workspace" });
    expect(
      platformRemediationForEntity(
        entity({ key: "domain:sender.example", attribution: "ptr-base-domain" }),
      ),
    ).toMatchObject({ kind: "unknown" });
    expect(platformRemediationForEntity(null, false)).toMatchObject({ kind: "unavailable" });
  });

  it("renders platform-specific SPF, DKIM and alignment steps for a failing source", () => {
    const markup = renderToStaticMarkup(
      createElement(PlatformRemediationPanel, {
        entity: entity({ key: "catalogue:postmark", name: "Postmark", compliancePercent: 72 }),
        entityEvidenceAvailable: true,
        hasRetainedFailure: true,
      }),
    );

    expect(markup).toContain('id="platform-remediation"');
    expect(markup).toContain('data-platform-remediation-key="postmark"');
    expect(markup).toContain('data-v2-finding="platform-remediation"');
    expect(markup).toContain("border-l-2");
    expect(markup).toContain("Custom Return-Path");
    expect(markup).toContain("pm.mtasv.net");
    expect(markup).toContain("DKIM");
    expect(markup).toContain("What alignment this can achieve");
    expect(markup).toContain("Official sources, verified 25 Aug 2026");
  });

  it("renders the verification date recorded for a new catalogue source", () => {
    const markup = renderToStaticMarkup(
      createElement(PlatformRemediationPanel, {
        entity: entity({ key: "catalogue:amazon-ses", name: "Amazon SES", compliancePercent: 72 }),
        hasRetainedFailure: true,
      }),
    );

    expect(markup).toContain('data-platform-remediation-key="amazon-ses"');
    expect(markup).toContain("Official sources, verified 29 Dec 2026");
    expect(markup).not.toContain("Official sources, verified 25 Aug 2026");
  });

  it("renders non-empty named remediation for every supported catalogue entry", () => {
    for (const remediation of Object.values(PLATFORM_REMEDIATIONS)) {
      const markup = renderToStaticMarkup(
        createElement(PlatformRemediationPanel, {
          entity: entity({
            key: `catalogue:${remediation.key}`,
            name: remediation.name,
            compliancePercent: 0,
          }),
          entityEvidenceAvailable: true,
          hasRetainedFailure: true,
        }),
      );

      expect(markup).toContain(`data-platform-remediation-key="${remediation.key}"`);
      expect(markup).toContain(`Authenticate ${remediation.name}`);
      expect(markup).toContain(renderedText(remediation.spf.summary));
      expect(markup).toContain(renderedText(remediation.dkim.summary));
      expect(markup).toContain(renderedText(remediation.alignment));
      expect(markup).toContain("Official sources");
      for (const source of remediation.sources) {
        expect(markup).toContain(`href="${source.url}"`);
      }
    }
  });

  it("does not label a healthy source as needing remediation", () => {
    const markup = renderToStaticMarkup(
      createElement(PlatformRemediationPanel, {
        entity: entity({ key: "catalogue:microsoft-365", compliancePercent: 100 }),
        entityEvidenceAvailable: true,
        hasRetainedFailure: false,
      }),
    );
    expect(markup).toBe("");
  });

  it("requires both aligned mechanisms to fail in retained source evidence", () => {
    expect(
      hasRetainedDmarcFailure([
        { dkimEvaluated: "pass", spfEvaluated: "fail" },
        { dkimEvaluated: "fail", spfEvaluated: "pass" },
      ]),
    ).toBe(false);
    expect(hasRetainedDmarcFailure([{ dkimEvaluated: "fail", spfEvaluated: "fail" }])).toBe(true);
  });

  it("does not treat unknown or missing evaluated outcomes as retained failures", () => {
    expect(
      hasRetainedDmarcFailure([
        { dkimEvaluated: "unknown", spfEvaluated: "fail" },
        { dkimEvaluated: "fail" },
        { dkimEvaluated: null, spfEvaluated: "unavailable" },
      ]),
    ).toBe(false);
  });

  it("gives a failing unknown source generic investigation steps without inventing a platform", () => {
    const markup = renderToStaticMarkup(
      createElement(PlatformRemediationPanel, {
        entity: entity({
          key: "address:192.0.2.15",
          name: "192.0.2.15",
          attribution: "unresolved",
          compliancePercent: 0,
        }),
        entityEvidenceAvailable: true,
        hasRetainedFailure: true,
      }),
    );
    expect(markup).toContain('data-platform-remediation-key="unknown"');
    expect(markup).toContain("No known sending platform is strongly attributed");
    expect(markup).toContain("Do not add an SPF include based on PTR or network ownership alone");
  });

  it("keeps an unavailable attribution distinct from unknown platform guidance", () => {
    const markup = renderToStaticMarkup(
      createElement(PlatformRemediationPanel, {
        entity: entity({ key: "catalogue:microsoft-365", compliancePercent: 0 }),
        entityEvidenceAvailable: false,
        hasRetainedFailure: true,
      }),
    );

    expect(markup).toContain('data-platform-remediation-key="unavailable"');
    expect(markup).toContain("Source attribution evidence is unavailable");
    expect(markup).not.toContain("Authenticate Microsoft 365");
  });
});

function entity(overrides = {}) {
  return {
    key: "catalogue:google-workspace",
    name: "Google Workspace",
    attribution: "catalogue",
    weak: false,
    decision: "uncategorized",
    proposedDecision: null,
    decisionConflict: null,
    messageCount: 10,
    compliancePercent: 80,
    showAddressesByDefault: true,
    addresses: [{ ip: "192.0.2.15", messageCount: 10, passingMessages: 8 }],
    ...overrides,
  };
}

function renderedText(value) {
  const markup = renderToStaticMarkup(createElement("span", null, value));
  return markup.slice("<span>".length, -"</span>".length);
}
