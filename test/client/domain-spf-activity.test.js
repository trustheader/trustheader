import { expect as browserExpect, chromium } from "@playwright/test";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import DomainSpfActivityPage, {
  SpfActivityResults,
  spfActivityHref,
} from "../../src/client/domain-spf-activity.jsx";

describe("SPF activity domain section", () => {
  it("encodes the selected domain and window", () => {
    expect(spfActivityHref("example.invalid/path", 90)).toBe(
      "/api/v1/spf-activity?policyDomain=example.invalid%2Fpath&rangeDays=90",
    );
  });

  it("renders absence caveats and preview-only pruning without a publish action", () => {
    const markup = renderToStaticMarkup(
      createElement(SpfActivityResults, {
        activity: {
          policyDomain: "example.invalid",
          rangeDays: 30,
          recordState: "valid",
          sourceRecord: "v=spf1 include:quiet.invalid -all",
          terms: [
            {
              id: "root:0",
              depth: 0,
              domain: "example.invalid",
              term: "include:quiet.invalid",
              kind: "include",
              evidence: "none-observed",
              messageCount: 0,
              entities: [],
              removableFromRoot: true,
            },
          ],
          caveats: [
            "No observed mail is absence of evidence, not proof that a sender is safe to remove.",
            "Low-volume and standby senders may not appear in this window.",
          ],
          prunePreview: {
            record: "v=spf1 -all",
            removedTerms: ["include:quiet.invalid"],
            publishes: false,
          },
        },
      }),
    );
    const unavailableMarkup = renderToStaticMarkup(
      createElement(SpfActivityResults, {
        activity: {
          policyDomain: "example.invalid",
          rangeDays: 30,
          recordState: "unavailable",
          sourceRecord: null,
          terms: [],
          caveats: [],
          prunePreview: {
            record: null,
            removedTerms: [],
            publishes: false,
          },
        },
      }),
    );
    const page = renderToStaticMarkup(
      createElement(DomainSpfActivityPage, { domain: "example.invalid" }),
    );

    expect(markup).toContain("None observed in this window");
    expect(markup).toContain("<table");
    expect(markup).toContain(">SPF mechanism activity</caption>");
    expect(markup).toContain('scope="col"');
    expect(markup).toMatch(/absence of evidence/i);
    expect(markup).toMatch(/low-volume and standby/i);
    expect(markup).toContain("Preview only: nothing is published");
    expect(markup).toContain('aria-label="Copy value for reduced SPF record"');
    expect(markup).not.toMatch(/>Publish</u);
    expect(unavailableMarkup).not.toContain("Copy value");
    expect(page).toContain('data-screen="domain-spf-activity"');
    expect(page).toContain('data-v2-list="domain-spf-activity"');
    expect(page).not.toContain("data-wave24-stub");
  });
});

describe("SPF activity preview copy in Chromium", () => {
  const fixtureOrigin = "http://fixture.invalid";
  let browser;
  let script;

  beforeAll(async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { createElement } from 'react';
          import { createRoot } from 'react-dom/client';
          import DomainSpfActivityPage from './src/client/domain-spf-activity.jsx';
          import { StatusAnnouncerProvider } from './src/client/status-announcer.jsx';
          createRoot(document.getElementById('root')).render(
            createElement(StatusAnnouncerProvider, null, createElement(DomainSpfActivityPage, { domain: 'example.invalid' })),
          );
        `,
        resolveDir: process.cwd(),
      },
      bundle: true,
      write: false,
      format: "iife",
      jsx: "automatic",
      loader: { ".css": "empty" },
    });
    script = bundle.outputFiles[0].text;
    browser = await chromium.launch();
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
  });

  it("copies the review-only SPF prune preview without adding a publish action", async () => {
    const previewRecord = "v=spf1 include:active.example.invalid -all";
    const apiRequests = [];
    const page = await browser.newPage();
    try {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", {
          value: { writeText: async (value) => window.sessionStorage.setItem("clipboard", value) },
        });
      });
      await page.route(`${fixtureOrigin}/**`, (route) => {
        const request = route.request();
        const { pathname, search } = new URL(request.url());
        if (pathname === "/domains/example.invalid/spf-activity") {
          return route.fulfill({
            contentType: "text/html",
            body: '<div id="root"></div><script defer src="/spf-activity-test.js"></script>',
          });
        }
        if (pathname === "/spf-activity-test.js") {
          return route.fulfill({ contentType: "text/javascript", body: script });
        }
        apiRequests.push(`${request.method()} ${pathname}${search}`);
        if (pathname === "/api/v1/spf-activity" && request.method() === "GET") {
          return route.fulfill({
            json: {
              status: "ok",
              data: {
                policyDomain: "example.invalid",
                rangeDays: 30,
                recordState: "valid",
                sourceRecord: "v=spf1 include:active.example.invalid include:quiet.invalid -all",
                terms: [
                  {
                    id: "root:0",
                    depth: 0,
                    domain: "example.invalid",
                    term: "include:quiet.invalid",
                    kind: "include",
                    evidence: "none-observed",
                    messageCount: 0,
                    entities: [],
                    removableFromRoot: true,
                  },
                ],
                caveats: ["No observed mail is absence of evidence."],
                prunePreview: {
                  record: previewRecord,
                  removedTerms: ["include:quiet.invalid"],
                  publishes: false,
                },
              },
            },
          });
        }
        return route.abort();
      });

      await page.goto(`${fixtureOrigin}/domains/example.invalid/spf-activity`);
      const screen = page.locator('[data-screen="domain-spf-activity"]');
      await browserExpect(screen.getByLabel("SPF prune preview")).toContainText(previewRecord);

      const copy = screen.getByRole("button", {
        name: "Copy value for reduced SPF record",
        exact: true,
      });
      await browserExpect(copy).toHaveText("Copy value");
      await copy.click();

      expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(previewRecord);
      await browserExpect(
        screen.getByRole("button", { name: "Copied value for reduced SPF record", exact: true }),
      ).toHaveText("Copied");
      await browserExpect(page.getByRole("status")).toContainText(
        "Copied value for reduced SPF record.",
      );
      await browserExpect(screen.getByRole("button", { name: /publish/iu })).toHaveCount(0);
      expect(apiRequests).toEqual([
        "GET /api/v1/spf-activity?policyDomain=example.invalid&rangeDays=30",
      ]);
    } finally {
      await page.close();
    }
  }, 30_000);
});
