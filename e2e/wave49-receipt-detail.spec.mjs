import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];

for (const theme of themes) {
  test(`receipt evidence detail renders and restores focus in ${theme}`, async ({ page }) => {
    await configureAppearance(page, theme);
    const { mutations, releaseEvidence } = await installFixtures(page);

    await page.goto("/reports?policyDomain=synthetic.invalid", {
      waitUntil: "domcontentloaded",
    });
    const screen = page.locator('[data-screen="reports"]');
    const trigger = screen.getByRole("button", { name: "Receipt evidence", exact: true });
    await expect(trigger).toBeVisible();
    await trigger.click();

    const detail = screen.locator("#report-evidence-detail");
    await expect(
      detail.getByRole("status").filter({ hasText: "Loading receipt evidence…" }),
    ).toBeVisible();
    await expect(detail).toBeFocused();
    const close = detail.getByRole("button", { name: "Close receipt evidence" });
    await close.focus();
    releaseEvidence();
    await expect(
      detail.getByRole("heading", { name: "Receipt evidence for report 12" }),
    ).toBeVisible();
    await expect(detail.getByLabel("Canonical report summary")).toBeVisible();
    await expect(close).toBeFocused();
    await expect(detail.getByText("Recorded at receipt", { exact: true })).toBeVisible();
    await expect(detail.getByText("SHA-256", { exact: true })).toBeVisible();
    await expect(detail.getByText("Stored byte size", { exact: true })).toBeVisible();
    await expect(detail.getByText("synthetic-private-object-key", { exact: false })).toHaveCount(0);
    await expect(detail.getByText("synthetic-envelope-sender", { exact: false })).toHaveCount(0);
    await expect(detail.getByText("synthetic-source-event", { exact: false })).toHaveCount(0);
    await expect(detail.getByText("Envelope sender", { exact: true })).toHaveCount(0);
    await expect(detail.getByText("Source event ID", { exact: true })).toHaveCount(0);

    const contrast = await textContrast(detail);
    expect(contrast.length, "Receipt detail must contain measurable text.").toBeGreaterThan(0);
    for (const sample of contrast) {
      expect(sample.ratio, `${sample.tag} must meet AA.`).toBeGreaterThanOrEqual(4.5);
    }

    await page.keyboard.press("Escape");
    await expect(detail).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(mutations, "Receipt evidence presentation must not write to the service.").toEqual([]);
    test.info().annotations.push({
      type: "renderer-only",
      description: "Report summary/evidence reads were shape-only intercepted fixtures.",
    });
  });
}

/** @param {import("@playwright/test").Page} page @param {"light" | "dark"} theme */
async function configureAppearance(page, theme) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
}

/** @param {import("@playwright/test").Page} page */
async function installFixtures(page) {
  /** @type {string[]} */
  const mutations = [];
  /** @type {() => void} */
  let releaseEvidence = () => {
    throw new Error("Evidence gate was not initialized.");
  };
  const evidenceGate = new Promise((resolve) => {
    releaseEvidence = () => resolve(undefined);
  });
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") {
      mutations.push(`${request.method()} ${new URL(request.url()).pathname}`);
      await route.abort();
      return;
    }
    const url = new URL(request.url());
    let data;
    if (url.pathname === "/api/v1/domains") data = { domains: [{ domain: "synthetic.invalid" }] };
    else if (url.pathname === "/api/v1/report-surface") data = reportSurfaceFixture();
    else if (url.pathname === "/api/v1/reports" && url.searchParams.has("limit")) {
      data = { reports: [reportFixture()], nextCursor: null };
    } else if (url.pathname === "/api/v1/reports/12") data = { report: summaryFixture() };
    else if (url.pathname === "/api/v1/reports/12/records") {
      data = { availability: "retention-expired", rows: [], nextOffset: null };
    } else if (url.pathname === "/api/v1/reports/12/evidence") {
      await evidenceGate;
      data = { evidence: evidenceFixture() };
    } else {
      await route.continue();
      return;
    }
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ apiVersion: "v1", status: "ok", data }),
    });
  });
  return { mutations, releaseEvidence: () => releaseEvidence() };
}

function reportFixture() {
  return {
    id: 12,
    reportType: "dmarc-aggregate",
    policyDomain: "synthetic.invalid",
    reporterName: "Example receiver",
    periodStart: 1_700_000_000,
    periodEnd: 1_700_086_400,
    receivedAt: "2026-09-01T12:00:00.000Z",
    recordCount: 3,
    warnings: { state: "none", items: [] },
    authenticity: { state: "high", label: "High", detail: "Authenticated report" },
    archive: { state: "unavailable", objectKey: null, downloadHref: null, detail: "Unavailable" },
  };
}

function summaryFixture() {
  return {
    id: 12,
    reportType: "dmarc-aggregate",
    policyDomain: "synthetic.invalid",
    periodStart: 1_700_000_000,
    periodEnd: 1_700_086_400,
    receivedAt: "2026-09-01T12:00:00.000Z",
    recordCount: 3,
  };
}

function evidenceFixture() {
  return {
    reportId: 12,
    receivedAt: "2026-09-01T12:00:00.000Z",
    detectedFormat: "dmarc-aggregate",
    schemaGeneration: "rfc9990",
    evidenceRecorded: true,
    objectKey: "synthetic-private-object-key",
    envelopeFrom: "synthetic-envelope-sender",
    sourceEventId: "synthetic-source-event",
    rawSize: 2048,
    sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    warnings: [],
    authenticity: { assessedAt: null, provenance: null, reasons: [] },
  };
}

function reportSurfaceFixture() {
  return {
    reports: [reportFixture()],
    failureReports: [],
    failureReportPrivacy: {
      retained: "Shape only",
      discarded: "Content discarded",
      rawArchive: "Bounded",
    },
    triageItems: [],
    sourceVolume: { rows: [], longTail: null },
    alignment: {
      totalMessages: 0,
      compliantMessages: 0,
      failedMessages: 0,
      unknownMessages: 0,
      alignedPassRate: null,
      buckets: [],
    },
  };
}
