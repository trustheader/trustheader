import { expect as browserExpect, chromium } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  domainIntentFixture,
  intentFixtureOrigin,
  intentFixturePath,
} from "../support/domain-intent-fixture.js";

let browser;
let script;
beforeAll(async () => {
  const result = await build({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import DomainManagement from './src/client/domain-management.jsx';
        const { pathname } = window.location;
        createRoot(document.getElementById('root')).render(<DomainManagement pathname={pathname}/>);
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

async function withDomain(seed, exercise) {
  const fixture = domainIntentFixture(seed);
  const page = await browser.newPage({ serviceWorkers: "block" });
  try {
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== intentFixtureOrigin) return route.abort();
      if (url.pathname === intentFixturePath && route.request().method() === "GET")
        return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      return fixture.reply(route);
    });
    const open = async () => {
      await page.goto(`${intentFixtureOrigin}${intentFixturePath}`);
      const journeyRead = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/v1/setup-journey",
      );
      await page.addScriptTag({ content: script });
      const journey = await journeyRead;
      expect(journey.status()).toBe(seed.failJourney ? 503 : 200);
      await journey.finished();
      await browserExpect(page.getByLabel("Sending intent", { exact: true })).toBeVisible();
      await browserExpect(
        page.getByRole("heading", {
          name:
            seed.failJourney || seed.mx === "unavailable"
              ? "MTA-STS applicability could not be checked"
              : seed.mx === "applicable"
                ? "Prepare an MTA-STS testing policy"
                : "MTA-STS does not apply",
          exact: true,
        }),
      ).toBeVisible();
      if (seed.failJourney || seed.mx === "unavailable") {
        // The unavailable heading can also be the first paint. Let the completed read render
        // before treating an absent suggestion as the settled result.
        await page.evaluate(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
      }
    };
    await open();
    await exercise(page, fixture, open);
  } finally {
    await page.close();
  }
}

describe("suggesting sending intent on the Records page", () => {
  it.each([
    {
      branch: "sending",
      seed: { count: 42, mx: "applicable", spf: "present" },
      button: "Review as sending",
      requested: false,
      selection: "sending",
      recommendation: "Sending-domain policy guidance",
    },
    {
      branch: "non-sending",
      seed: { count: 0 },
      button: "Review as non-sending",
      requested: true,
      selection: "non-sending",
      recommendation: "Non-sending domain hardening",
    },
  ])(
    "previews and saves the $branch suggestion separately",
    async (scenario) => {
      await withDomain(scenario.seed, async (page, fixture, open) => {
        const select = page.getByLabel("Sending intent", { exact: true });
        const review = page.getByRole("button", { name: scenario.button, exact: true });
        await browserExpect(select).toHaveValue("unknown");
        await browserExpect(
          review,
          "eligible unknown intent must offer an explicit review",
        ).toBeVisible();
        expect(fixture.patches).toEqual([]);
        const active = page.getByRole("checkbox", { name: /^Active\./u });
        await active.uncheck();
        await browserExpect(review).toHaveCount(0);
        await active.check();
        await browserExpect(review).toBeVisible();
        const confirmation = page.getByRole("region", {
          name: "Review sending intent",
          exact: true,
        });
        await review.click();
        await browserExpect(confirmation.getByRole("heading")).toBeFocused();
        expect(fixture.patches).toEqual([
          { intentionallyNonSending: scenario.requested, preview: true },
        ]);
        expect(fixture.savedIntent()).toBeNull();
        await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
        await browserExpect(select).toHaveValue("unknown");
        await browserExpect(select).toBeFocused();
        expect(fixture.savedIntent()).toBeNull();

        await review.click();
        await confirmation.getByRole("button", { name: "Save sending intent" }).click();
        const policy = page.getByRole("region", { name: "Policy recommendation", exact: true });
        await browserExpect(
          policy.getByRole("heading", { name: scenario.recommendation, exact: true }),
        ).toBeVisible();
        await browserExpect(select).toHaveValue(scenario.selection);
        await browserExpect(review).toHaveCount(0);
        expect(fixture.patches.slice(1)).toEqual([
          { intentionallyNonSending: scenario.requested, preview: true },
          { intentionallyNonSending: scenario.requested },
        ]);
        if (scenario.requested) {
          await browserExpect(policy.getByText("v=spf1 -all", { exact: true })).toBeVisible();
        } else {
          await browserExpect(
            policy.getByRole("link", { name: "Review rollout readiness" }),
          ).toBeVisible();
          await browserExpect(policy.getByRole("button", { name: /^Copy/ })).toHaveCount(0);
        }
        await open();
        await browserExpect(select).toHaveValue(scenario.selection);
        await browserExpect(
          policy.getByRole("heading", { name: scenario.recommendation, exact: true }),
        ).toBeVisible();
      });
    },
    15000,
  );

  it.each([
    { label: "no report history", count: 0, evidenceAvailability: "never-received" },
    { label: "expired detail", count: 0, evidenceAvailability: "retention-expired" },
    { label: "unknown message count", count: null },
    { label: "unavailable journey", count: 0, failJourney: true },
    { label: "unresolved MX", count: 0, mx: "unavailable" },
    { label: "receiving MX", count: 0, mx: "applicable" },
    { label: "unresolved SPF", count: 0, spf: "unresolved" },
    { label: "published SPF", count: 0, spf: "present" },
    { label: "stale DNS", count: 0, stale: true },
    { label: "unverified report routing", count: 0, reportingStatus: "incomplete" },
    { label: "already marked sending", count: 0, initialIntent: false },
    { label: "already marked non-sending", count: 42, initialIntent: true },
  ])(
    "does not suggest a change with $label",
    async (seed) => {
      await withDomain(seed, async (page, fixture) => {
        await browserExpect(
          page.getByRole("button", { name: /^Review as (non-)?sending$/u }),
        ).toHaveCount(0);
        expect(fixture.patches).toEqual([]);
      });
    },
    15000,
  );
});
