import { describe, expect, it } from "vitest";

import { type AlertEmailInput, renderAlertEmail } from "../../src/alerting/email-templates";
import { renderDesktopMail, renderMobileMail } from "./mail-render-harness";

const links = {
  surfaceHref: "https://app.example.invalid/alerts",
  settingsHref: "https://app.example.invalid/alerts/settings",
};

const designedTemplates: readonly AlertEmailInput[] = [
  {
    kind: "new-sender",
    policyDomain: "new-sender.example.invalid",
    sourceIp: "192.0.2.10",
    messageCount: 340,
    observationHours: 24,
    previouslyObserved: false,
    ...links,
  },
  {
    kind: "compliance-regression",
    policyDomain: "compliance.example.invalid",
    previousAlignedPercent: 96.1,
    currentAlignedPercent: 81.9,
    responsibleSources: ["192.0.2.11"],
    ...links,
  },
  {
    kind: "policy-downgrade",
    policyDomain: "policy.example.invalid",
    previousPolicy: "reject",
    currentPolicy: "none",
    previousRecord: "v=DMARC1; p=reject",
    currentRecord: "v=DMARC1; p=none",
    trustheaderInitiated: false,
    ...links,
  },
  {
    kind: "failure-spike",
    policyDomain: "failure.example.invalid",
    mechanism: "SPF",
    multiplier: 3.4,
    currentFailurePercent: 11.2,
    baselineFailurePercent: 3.3,
    baselineDays: 14,
    responsibleSources: ["192.0.2.12"],
    ...links,
  },
  {
    kind: "tls-delivery",
    policyDomain: "tls.example.invalid",
    resultType: "certificate-expired",
    mxHost: "mx.tls.example.invalid",
    failedSessions: 17,
    reportingSenders: 2,
    ...links,
  },
  {
    kind: "daily-digest",
    channelId: "primary-email",
    periodStart: "2026-08-27T00:00:00.000Z",
    periodEnd: "2026-08-28T00:00:00.000Z",
    domains: [
      {
        policyDomain: "digest.example.invalid",
        state: "action-needed",
        summary: "1 warning",
        surfaceHref: "https://app.example.invalid/domains/digest.example.invalid",
      },
    ],
    findings: [
      {
        title: "A sender needs review",
        detail: "The sender crossed the configured volume floor.",
        surfaceHref: "https://app.example.invalid/sources/192.0.2.13",
      },
    ],
    ...links,
  },
];

function firstDesignedTemplate(): AlertEmailInput {
  const input = designedTemplates[0];
  if (input === undefined) throw new Error("the designed template fixture is empty");
  return input;
}

describe("deterministic desktop mail rendering harness", () => {
  it.each(designedTemplates)(
    "renders the $kind template through every documented desktop profile",
    (input) => {
      const rendered = renderAlertEmail(input);
      const result = renderDesktopMail(rendered);

      expect(result.pass).toBe(true);
      expect(result.profiles.map((profile) => profile.name)).toEqual([
        "inline-desktop",
        "legacy-table-desktop",
      ]);
      for (const profile of result.profiles) {
        expect(profile.issues).toEqual([]);
        expect(profile.cardWidth).toBe(600);
        expect(profile.cardFitsViewport).toBe(true);
        expect(profile.tableCount).toBeGreaterThan(0);
        expect(profile.linkCount).toBeGreaterThanOrEqual(2);
        expect(profile.visibleText).toContain("TrustHeader");
        expect(profile.visibleText).toContain("Manage alert settings");
      }
    },
  );

  it.each(designedTemplates)(
    "renders the $kind template through the narrow-screen mobile and dark-mode profile",
    (input) => {
      const rendered = renderAlertEmail(input);
      for (const viewportWidth of [375, 480]) {
        const mobile = renderMobileMail(rendered, viewportWidth);
        expect(mobile.pass).toBe(true);
        expect(mobile.issues).toEqual([]);
        expect(mobile.cardWidth).toBe(viewportWidth);
        expect(mobile.cardFitsViewport).toBe(true);
        expect(mobile.hasColorSchemeMeta).toBe(true);
        expect(mobile.hasDarkModeStyles).toBe(true);
        expect(mobile.hasMobileMediaRules).toBe(true);
        expect(mobile.visibleText).toContain("TrustHeader");
        expect(mobile.visibleText).toContain("Manage alert settings");
      }
    },
  );

  it("uses the HTML width attribute when the legacy profile ignores max-width CSS", () => {
    const rendered = renderAlertEmail(firstDesignedTemplate());
    const legacyWidthMismatch = rendered.html.replace(
      'width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;"',
      'width="700" cellpadding="0" cellspacing="0" border="0" style="width:700px;"',
    );

    const result = renderDesktopMail({ ...rendered, html: legacyWidthMismatch });

    expect(result.pass).toBe(false);
    expect(result.profiles[1]?.issues).toEqual(
      expect.arrayContaining(["card-width-exceeds-contract", "table-width-exceeds-contract"]),
    );
  });

  it("fits narrow viewports in inline clients while catching fixed-width card overflow", () => {
    const rendered = renderAlertEmail(firstDesignedTemplate());
    const fluidResult = renderDesktopMail(rendered, 480);
    expect(fluidResult.profiles[0]?.cardWidth).toBe(480);
    expect(fluidResult.profiles[0]?.cardFitsViewport).toBe(true);
    expect(fluidResult.profiles[0]?.issues).toEqual([]);

    const fixedCard = rendered.html.replace(
      'width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;',
      'width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;',
    );
    const fixedResult = renderDesktopMail({ ...rendered, html: fixedCard }, 480);

    expect(fixedResult.pass).toBe(false);
    for (const profile of fixedResult.profiles) {
      expect(profile.cardWidth).toBe(600);
      expect(profile.cardFitsViewport).toBe(false);
      expect(profile.issues).toContain("card-overflows-viewport");
    }
  });

  it("rejects missing dark-mode rules, color-scheme metadata, or mobile media rules", () => {
    const rendered = renderAlertEmail(firstDesignedTemplate());
    const missingMeta = rendered.html.replace(
      '<meta name="supported-color-schemes" content="light dark">',
      "",
    );
    expect(renderMobileMail({ ...rendered, html: missingMeta }).issues).toContain(
      "missing-color-scheme-meta",
    );

    const missingDark = rendered.html.replace(
      "@media (prefers-color-scheme: dark)",
      "@media (prefers-color-scheme: light)",
    );
    expect(renderMobileMail({ ...rendered, html: missingDark }).issues).toContain(
      "missing-dark-mode-styles",
    );

    const missingMobile = rendered.html.replace(
      "@media only screen and (max-width: 600px)",
      "@media only screen and (min-width: 1200px)",
    );
    expect(renderMobileMail({ ...rendered, html: missingMobile }).issues).toContain(
      "missing-mobile-media-rules",
    );
  });

  it("rejects browser-only layout and remote-resource regressions", () => {
    const rendered = renderAlertEmail(firstDesignedTemplate());
    const unsafe = rendered.html.replace(
      '<body class="email-canvas" style="margin:0;padding:0;background-color:#f9f6f2;">',
      '<body class="email-canvas" style="display:flex;margin:0;background-image:url(https://assets.example.invalid/pixel);">',
    );

    const result = renderDesktopMail({ ...rendered, html: unsafe });

    expect(result.pass).toBe(false);
    for (const profile of result.profiles) {
      expect(profile.issues).toEqual(
        expect.arrayContaining(["unsupported-layout", "remote-resource"]),
      );
    }
  });

  it("rejects external stylesheet dependencies", () => {
    const rendered = renderAlertEmail(firstDesignedTemplate());
    const externalStylesheet = rendered.html.replace(
      "</head>",
      '<link rel="stylesheet preload" href="https://assets.example.invalid/mail.css"></head>',
    );

    const result = renderDesktopMail({ ...rendered, html: externalStylesheet });

    expect(result.pass).toBe(false);
    for (const profile of result.profiles) {
      expect(profile.issues).toContain("remote-resource");
    }
  });

  it("validates layout and resource safety inside the legacy conditional branch", () => {
    const rendered = renderAlertEmail(firstDesignedTemplate());
    const unsafeMsoBranch = rendered.html.replace(
      "table {border-collapse:collapse}",
      'table {border-collapse:collapse}</style><table role="presentation" width="700" cellpadding="0" cellspacing="0" border="0"><tr><td><img src="https://assets.example.invalid/pixel"></td></tr></table><style>',
    );

    const result = renderDesktopMail({ ...rendered, html: unsafeMsoBranch });

    expect(result.pass).toBe(false);
    expect(result.profiles[0]?.issues).not.toContain("remote-resource");
    expect(result.profiles[1]?.issues).toEqual(
      expect.arrayContaining(["remote-resource", "table-width-exceeds-contract"]),
    );
  });

  it("does not count fragment or unsafe-scheme anchors as action links", () => {
    const rendered = renderAlertEmail(firstDesignedTemplate());
    const unusableLinks = rendered.html
      .replace(`href="${links.surfaceHref}"`, 'href="#"')
      .replace(`href="${links.settingsHref}"`, 'href="javascript:alert(1)"');

    const result = renderDesktopMail({ ...rendered, html: unusableLinks });

    expect(result.pass).toBe(false);
    for (const profile of result.profiles) {
      expect(profile.linkCount).toBe(0);
      expect(profile.issues).toContain("missing-action-links");
    }
  });

  it("does not count anchors without a usable href as action links", () => {
    const rendered = renderAlertEmail(firstDesignedTemplate());
    const unusableLinks = rendered.html
      .replace(`href="${links.surfaceHref}"`, 'href=""')
      .replace(`href="${links.settingsHref}"`, "");

    const result = renderDesktopMail({ ...rendered, html: unusableLinks });

    expect(result.pass).toBe(false);
    for (const profile of result.profiles) {
      expect(profile.linkCount).toBe(0);
      expect(profile.issues).toContain("missing-action-links");
    }
  });
});
