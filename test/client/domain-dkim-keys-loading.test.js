import { build } from "esbuild";
import { chromium } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let browser;
let script;
const domain = "example.invalid";
const at = "2026-08-18T00:00:00Z";
function key(selector, state = "absent", firstObservedAt = null) {
  return {
    selector,
    state,
    firstObservedAt,
    lookupName: `${selector}._domainkey.${domain}`,
    lastObservedAt: at,
    lastChangedAt: null,
    ageDays: null,
    ageGuidance: "unavailable",
    providerManaged: false,
    cnameTarget: null,
    rotations: [],
  };
}
function health(selector, dnsState = "absent", discoverySources = ["catalogue-probe"]) {
  return { selector, dnsState, discoverySources, snapshotEvidence: null };
}
async function setup(keys, selectors, failProvenance = false, canManage = false) {
  const page = await browser.newPage();
  await page.route("http://fixture.invalid/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    if (url.pathname === "/api/v1/dkim-keys")
      return route.fulfill({ json: { status: "ok", data: { keys } } });
    return route.fulfill({
      status: failProvenance ? 503 : 200,
      json: {
        status: "ok",
        data: {
          selectorHealth: { policyDomain: url.searchParams.get("policyDomain"), selectors },
        },
      },
    });
  });
  await page.goto("http://fixture.invalid/");
  await page.addScriptTag({ content: script });
  await page.evaluate(
    ([value, manage]) => window.mountDkim(value, undefined, manage),
    [domain, canManage],
  );
  return page;
}

beforeAll(async () => {
  const result = await build({
    stdin: {
      contents: `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import Page from './src/client/domain-dkim-keys.jsx';
    const root = createRoot(document.getElementById('root'));
    window.mountDkim = (domain, request, canManageSelectors) =>
      root.render(React.createElement(Page, {domain, request, canManageSelectors}));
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

describe("DKIM keys real component API loading", () => {
  it("loads both APIs and renders one card, not catalogue miss cards", async () => {
    const page = await setup(
      [key("real", "present", at), key("guess")],
      [health("real", "present"), health("guess")],
    );
    try {
      await page.locator('[data-v2-list-items="dkim-keys"]').waitFor();
      expect(await page.locator("[data-v2-list-item]").count()).toBe(1);
      expect(await page.locator("body").innerText()).toContain("1 catalogue-only selector probe");
      expect(await page.locator("code").allTextContents()).toContain("real");
      expect(await page.locator("code").allTextContents()).not.toContain("guess");
    } finally {
      await page.close();
    }
  }, 30000);

  it("adds and removes a selector from the monitored list without waiting for DNS evidence", async () => {
    const page = await setup([], [], false, true);
    const selectors = new Set();
    try {
      await page.route("**/api/v1/dkim-keys?**", async (route) => {
        const request = route.request();
        const query = new URL(request.url()).searchParams;
        expect(query.get("policyDomain")).toBe(domain);
        if (request.method() === "POST") {
          const { selector } = request.postDataJSON();
          selectors.add(selector);
          return route.fulfill({ json: { status: "ok", data: { selector } } });
        }
        if (request.method() === "DELETE") {
          const selector = query.get("selector");
          selectors.delete(selector);
          return route.fulfill({ json: { status: "ok", data: { selector } } });
        }
        return route.fulfill({
          json: { status: "ok", data: { keys: [], monitoredSelectors: [...selectors] } },
        });
      });
      const settings = page.getByRole("region", { name: "Monitored DKIM selectors" });
      await settings.getByRole("textbox", { name: "DKIM selector" }).fill("rotation.next");
      await settings.getByRole("button", { name: "Add selector" }).click();
      const remove = settings.getByRole("button", { name: "Remove selector rotation.next" });
      await remove.click();
      await settings.getByText("No selectors added.").waitFor();
      expect([...selectors]).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30000);

  it("keeps report-observed, historically present and ambiguous keys", async () => {
    const page = await setup(
      [key("reported"), key("retired", "absent", at), key("ambiguous", "ambiguous")],
      [
        health("reported", "absent", ["report-observed"]),
        health("retired"),
        health("ambiguous", "ambiguous"),
      ],
    );
    try {
      await page.locator('[data-v2-list-items="dkim-keys"]').waitFor();
      expect(await page.locator("[data-v2-list-item]").count()).toBe(3);
    } finally {
      await page.close();
    }
  }, 30000);

  it("does not interpret failed provenance as all hidden, and retries", async () => {
    const page = await setup([key("guess")], [health("guess")], true);
    try {
      await page.getByText("DKIM key history is unavailable", { exact: true }).waitFor();
      expect(await page.locator("[data-v2-list-item]").count()).toBe(0);
      expect(await page.locator("body").innerText()).not.toContain("catalogue-only selector probe");
      await page.route("**/api/v1/assessment-surface?**", (route) =>
        route.fulfill({
          json: {
            status: "ok",
            data: { selectorHealth: { policyDomain: domain, selectors: [health("guess")] } },
          },
        }),
      );
      await page.getByRole("button", { name: "Try again to load this view", exact: true }).click();
      await page.getByText(/1 catalogue-only selector probe/).waitFor();
    } finally {
      await page.close();
    }
  }, 30000);

  it("cancels both old-domain requests and ignores late responses", async () => {
    const page = await setup([], []);
    try {
      await page.evaluate(() => {
        window.pending = [];
        window.aborted = 0;
        window.request = (url, options) =>
          new Promise((resolve) => {
            options.signal.addEventListener("abort", () => window.aborted++);
            window.pending.push({ url, resolve });
          });
        window.mountDkim("old.invalid", window.request);
      });
      await page.waitForFunction(() => window.pending.length === 2);
      await page.evaluate(() => window.mountDkim("new.invalid", window.request));
      await page.waitForFunction(() => window.pending.length === 4 && window.aborted === 2);
      await page.evaluate(() => {
        for (const entry of window.pending) {
          const old = entry.url.includes("old.invalid");
          const selector = old ? "old-key" : "new-key";
          entry.resolve({
            ok: true,
            json: async () => ({
              status: "ok",
              data: entry.url.includes("dkim-keys")
                ? {
                    keys: [
                      {
                        selector,
                        state: "present",
                        firstObservedAt: null,
                        lookupName: selector,
                        ageDays: null,
                        lastObservedAt: null,
                        lastChangedAt: null,
                        rotations: [],
                        ageGuidance: "unavailable",
                      },
                    ],
                  }
                : {
                    selectorHealth: {
                      policyDomain: old ? "old.invalid" : "new.invalid",
                      selectors: [
                        {
                          selector,
                          dnsState: "present",
                          discoverySources: ["catalogue-probe"],
                        },
                      ],
                    },
                  },
            }),
          });
        }
      });
      await page.locator('[data-v2-list-items="dkim-keys"]').waitFor();
      expect(await page.locator("code").allTextContents()).toContain("new-key");
      expect(await page.locator("body").innerText()).not.toContain("old-key");
    } finally {
      await page.close();
    }
  }, 30000);
});
