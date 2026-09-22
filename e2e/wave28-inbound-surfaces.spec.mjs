import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

/**
 * These are synthetic seeded fallbacks for the read surfaces only. They exercise the
 * presentation contract without making a populated-production claim. The live proof remains a
 * separate root-run operation after MSS-0325 lands.
 */
test.describe("Wave 28 inbound read surfaces (seeded fallback)", () => {
  test("renders correspondent volume and keeps forwarding/list copies out of verdict mix", async ({
    page,
  }) => {
    await installSyntheticCorrespondentRoutes(page);

    await page.goto("/inbound");
    const screen = page.locator('[data-screen="inbound-correspondents"]');
    await expect(screen).toBeVisible({ timeout: 30_000 });

    const card = screen.locator('[data-correspondent="sender.invalid"]');
    await expect(card).toBeVisible();
    await expect(card).toContainText("Observed volume");
    await expect(card).toContainText("4");
    await expect(card).toContainText("Forwarded");
    await expect(card).toContainText("List traffic");
    await expect(card).toContainText("1 pass, 0 fail, 0 none, and 1 not assessable");
    await expect(screen.locator('[data-inbound-verdict-quality="not-assessable"]')).toContainText(
      "excluded from scores and rates",
    );
    await expect(card).toContainText("First contact");
    await expect(card).not.toContainText("message body");
    await expect(card).not.toContainText("subject");
  });

  test("renders shape-only ARC evidence and an explicit not-assessable verdict state", async ({
    page,
  }) => {
    await installSyntheticCorrespondentRoutes(page);

    await page.goto(`/inbound/correspondents/${encodeURIComponent("sender.invalid")}`);
    const screen = page.locator('[data-screen="inbound-correspondent"]');
    await expect(screen).toBeVisible({ timeout: 30_000 });
    await expect(
      screen.getByRole("heading", { name: "Correspondent: sender.invalid" }),
    ).toBeVisible();

    const quality = screen.getByRole("region", { name: "Correspondent verdict quality" });
    await expect(quality).toContainText("Includes not-assessable evidence");
    await expect(screen.locator('[data-inbound-verdict-quality="not-assessable"]')).toContainText(
      "excluded from scores and rates",
    );
    await expect(screen.getByRole("region", { name: "Header-derived evidence" })).toContainText(
      "Authentication-result entries",
    );
    await expect(screen.getByRole("region", { name: "Header-derived evidence" })).toContainText(
      "ARC seals",
    );
    await expect(screen).toContainText("No body, subject, or address local part is available");
  });

  test("renders forwarding-hop exclusion as a visible not-assessable signal", async ({ page }) => {
    await installSyntheticSignalRoute(page);

    await page.goto("/inbound/signals");
    const screen = page.locator('[data-screen="inbound-signals"]');
    await expect(screen).toBeVisible({ timeout: 30_000 });

    const signal = screen.locator('[data-inbound-signal="not-assessable"]');
    await expect(signal).toBeVisible();
    await expect(signal).toContainText("Not assessable");
    await expect(signal).toContainText("sender.invalid");
    await expect(signal).toContainText("This evidence is excluded from inbound scores and rates.");
    await expect(screen.locator('[data-inbound-verdict-quality="not-assessable"]')).toContainText(
      "excluded from scores and rates",
    );
    await expect(signal).not.toContainText("message body");
    await expect(signal).not.toContainText("subject");
  });
});

/** @param {import('@playwright/test').Page} page */
async function installSyntheticCorrespondentRoutes(page) {
  await page.route(
    (url) => {
      const parsed = new URL(url);
      return (
        parsed.pathname === "/api/v1/inbound/correspondents" ||
        parsed.pathname === "/api/v1/inbound/correspondents/sender.invalid"
      );
    },
    async (route) => {
      const parsed = new URL(route.request().url());
      const data =
        parsed.pathname === "/api/v1/inbound/correspondents"
          ? {
              correspondents: [correspondent("sender.invalid"), correspondent("first.invalid")],
              quality: quality(),
              extractionLoss: extractionLoss(),
            }
          : {
              correspondent: correspondent("sender.invalid"),
              quality: quality(),
              extractionLoss: extractionLoss(),
            };
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ status: "ok", data }),
      });
    },
  );
}

function quality() {
  return {
    status: "not-assessable",
    qualityState: "not-assessable",
    assessedAt: "2026-08-26T10:00:00.000Z",
    reason: "forwarded-re-evaluation",
    remediation: "Assess the original receiving hop separately.",
    exclusion: { fromScores: true, fromRates: true, visible: true },
  };
}

function extractionLoss() {
  return {
    window: { start: "2026-08-01T00:00:00.000Z", end: "2026-08-31T00:00:00.000Z" },
    observationState: "partial",
    recordedRejections: 3,
    byReason: [{ reason: "inbound-non-message-part-too-large", count: 3 }],
    rejectionShare: null,
  };
}

/** @param {import('@playwright/test').Page} page */
async function installSyntheticSignalRoute(page) {
  await page.route(
    (url) => new URL(url).pathname === "/api/v1/inbound/signals",
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          status: "ok",
          data: {
            quality: {
              status: "not-assessable",
              qualityState: "not-assessable",
              assessedAt: "2026-08-26T10:00:00.000Z",
              reason: "forwarded-re-evaluation",
              remediation: "Assess the original receiving hop separately.",
              exclusion: {
                fromScores: true,
                fromRates: true,
                visible: true,
              },
            },
            extractionLoss: extractionLoss(),
            signals: [
              {
                id: "synthetic:not-assessable:sender.invalid",
                kind: "not-assessable",
                subjectCorrespondentDomain: "sender.invalid",
                evidence: {
                  qualityState: "not-assessable",
                  reason: "forwarded-re-evaluation",
                  excludedFromScores: true,
                  excludedFromRates: true,
                },
                observedAt: "2026-08-26T10:00:00.000Z",
              },
            ],
          },
        }),
      });
    },
  );
}

/** @param {string} domain */
function correspondent(domain) {
  return {
    domain,
    firstSeenAt: "2026-08-26T10:00:00.000Z",
    lastSeenAt: "2026-08-26T10:03:00.000Z",
    volume: domain === "sender.invalid" ? 4 : 1,
    verdictMix:
      domain === "sender.invalid"
        ? { pass: 1, fail: 0, none: 0, notAssessable: 1 }
        : { pass: 0, fail: 0, none: 1, notAssessable: 0 },
    forwardedVolume: domain === "sender.invalid" ? 1 : 0,
    listVolume: domain === "sender.invalid" ? 1 : 0,
    firstContact: domain !== "sender.invalid",
    arcEvidence:
      domain === "sender.invalid"
        ? [
            {
              receivedAt: "2026-08-26T10:02:00.000Z",
              authenticationResults: ["synthetic-arc-authentication-results"],
              seals: ["synthetic-arc-seal"],
              listIdDomains: [],
            },
          ]
        : [],
  };
}
