import { chromium } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let browser;
let script;

function baseSetup(enabled) {
  return {
    enabled,
    privacy: "metadata-only-bodies-discarded-before-any-write",
    extractionLoss: {
      window: { start: "2026-08-01T00:00:00.000Z", end: "2026-08-31T00:00:00.000Z" },
      observationState: "unavailable",
      recordedRejections: null,
      byReason: [],
      rejectionShare: null,
    },
    channels: enabled
      ? [
          {
            channelId: "a".repeat(32),
            address: "inbound+synthetic@ingest.example.invalid",
            providerPath: "microsoft-365",
            receiptVerification: {
              state: "unverified",
              enabledAt: "2026-08-19T12:00:00.000Z",
              receiptObservedAt: null,
            },
          },
        ]
      : [],
    receivingRoutes: [],
  };
}

async function mountSetup(setup) {
  const page = await browser.newPage();
  await page.route("http://fixture.invalid/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/") {
      return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    }
    if (url.pathname === "/api/v1/inbound/setup") {
      return route.fulfill({ json: { status: "ok", data: setup } });
    }
    if (url.pathname === "/api/v1/inbound/signals") {
      return route.fulfill({
        json: {
          status: "ok",
          data: {
            signals: [],
            quality: {
              status: "unavailable",
              channels: [],
              eligiblePass: 0,
              eligibleFail: 0,
              excludedCount: 0,
              eligibleObservationRate: null,
              tenantScore: null,
            },
            extractionLoss: setup.extractionLoss,
          },
        },
      });
    }
    if (url.pathname === "/api/v1/inbound/capture-window") {
      return route.fulfill({
        json: {
          status: "ok",
          data: {
            window: {
              state: "closed",
              openedAt: null,
              expiresAt: null,
              capturedSampleCount: 0,
              lastCapturedAt: null,
            },
          },
        },
      });
    }
    return route.fulfill({ status: 404, body: "Not found" });
  });
  await page.goto("http://fixture.invalid/");
  await page.addScriptTag({ content: script });
  await page.evaluate(() => window.mountInboundSetup());
  return page;
}

beforeAll(async () => {
  const result = await build({
    stdin: {
      contents: `
        import { createElement } from "react";
        import { createRoot } from "react-dom/client";
        import InboundSetupPage from "./src/client/inbound-setup.jsx";
        const root = createRoot(document.getElementById("root"));
        window.mountInboundSetup = () => root.render(createElement(InboundSetupPage));
      `,
      resolveDir: process.cwd(),
      loader: "jsx",
    },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    loader: { ".css": "empty" },
  });
  script = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true });
}, 30000);

afterAll(async () => {
  await browser?.close();
});

describe("InboundSetupPage ready layout and collapsed notes", () => {
  it("surfaces EnableForm above collapsed disclosures while keeping PrivacyBoundary visible", async () => {
    const page = await mountSetup(baseSetup(false));
    try {
      const enableRegion = page.getByRole("region", { name: "Enable inbound analysis" });
      await enableRegion.waitFor();

      const privacy = page.getByRole("region", { name: "Inbound privacy boundary" });
      const notes = page.locator("details[data-inbound-evidence-notes]");
      const copyGuidance = page.getByRole("region", { name: "Inbound copy mechanism guidance" });
      const coverage = page.getByRole("region", { name: "Inbound evidence coverage" });
      const extractionLoss = page.getByRole("region", {
        name: "Inbound extraction-loss observation",
      });

      expect(await privacy.isVisible()).toBe(true);
      expect(await enableRegion.isVisible()).toBe(true);
      expect(await notes.count()).toBe(1);
      expect(await notes.getAttribute("open")).toBeNull();
      expect(await copyGuidance.isVisible()).toBe(false);
      expect(await coverage.isVisible()).toBe(false);
      expect(await extractionLoss.isVisible()).toBe(false);

      const enableBox = await enableRegion.boundingBox();
      const notesBox = await notes.boundingBox();
      expect(enableBox).not.toBeNull();
      expect(notesBox).not.toBeNull();
      expect(enableBox.y).toBeLessThan(notesBox.y);

      await notes.locator("summary").click();
      expect(await copyGuidance.isVisible()).toBe(true);
      expect(await coverage.isVisible()).toBe(true);
      expect(await extractionLoss.isVisible()).toBe(true);
    } finally {
      await page.close();
    }
  });

  it("surfaces SetupGuide above collapsed disclosures when already enabled", async () => {
    const page = await mountSetup(baseSetup(true));
    try {
      const addressRegion = page.getByRole("region", { name: "Inbound routing address" });
      await addressRegion.waitFor();

      const privacy = page.getByRole("region", { name: "Inbound privacy boundary" });
      const notes = page.locator("details[data-inbound-evidence-notes]");

      expect(await privacy.isVisible()).toBe(true);
      expect(await notes.count()).toBe(1);
      expect(await notes.getAttribute("open")).toBeNull();

      const guideBox = await addressRegion.boundingBox();
      const notesBox = await notes.boundingBox();
      expect(guideBox).not.toBeNull();
      expect(notesBox).not.toBeNull();
      expect(guideBox.y).toBeLessThan(notesBox.y);

      await notes.locator("summary").click();
      expect(
        await page.getByRole("region", { name: "Inbound copy mechanism guidance" }).isVisible(),
      ).toBe(true);
      expect(
        await page.getByRole("region", { name: "Inbound evidence coverage" }).isVisible(),
      ).toBe(true);
      expect(
        await page.getByRole("region", { name: "Inbound extraction-loss observation" }).isVisible(),
      ).toBe(true);
    } finally {
      await page.close();
    }
  });
});
