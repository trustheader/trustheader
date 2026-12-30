import { chromium, expect as expectPage } from "@playwright/test";
import { build } from "esbuild";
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
    import {StatusAnnouncerProvider} from './src/client/status-announcer.jsx';
    const root = createRoot(document.getElementById('root'));
    window.mountDkim = (domain, request, canManageSelectors) =>
      root.render(React.createElement(StatusAnnouncerProvider, null,
        React.createElement(Page, {domain, request, canManageSelectors})));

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

  it("links DKIM selector validation errors to the input and announces them on Enter", async () => {
    const page = await setup([], [], false, true);
    try {
      await page.route("**/api/v1/dkim-keys?**", async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        return route.fulfill({
          status: 400,
          json: {
            status: "error",
            error: { code: "invalid-request", message: "Enter a valid DKIM selector" },
          },
        });
      });
      const settings = page.getByRole("region", { name: "Monitored DKIM selectors" });
      const selector = settings.getByRole("textbox", { name: "DKIM selector" });
      await selector.fill("invalid selector");
      await selector.press("Enter");
      await expectPage(selector).toHaveAttribute("aria-invalid", "true");
      await expectPage(selector).toHaveAccessibleDescription(
        /Added selectors are checked in future DNS snapshots.*Enter a valid DKIM selector/u,
      );
      await expectPage(selector).toBeFocused();
      await expectPage(settings.getByRole("alert")).toHaveText("Enter a valid DKIM selector");
      await selector.fill("rotation.next");
      await expectPage(selector).not.toHaveAttribute("aria-invalid", "true");
      await expectPage(selector).toHaveAccessibleDescription(/Added selectors are checked/u);
    } finally {
      await page.close();
    }
  }, 30000);

  it("announces selector changes and retains keyboard focus while updating the monitored list", async () => {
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
      const selector = settings.getByRole("textbox", { name: "DKIM selector" });
      const announcer = page.locator('[role="status"][aria-live="polite"]');
      await selector.fill("rotation.next");
      await page.keyboard.press("Tab");
      await expectPage(settings.getByRole("button", { name: "Add selector" })).toBeFocused();
      await page.keyboard.press("Enter");
      const remove = settings.getByRole("button", { name: "Remove selector rotation.next" });
      await expectPage(remove).toBeEnabled();
      await expectPage(announcer).toHaveText("Monitored selector rotation.next added.");
      await expectPage(selector).toHaveValue("");
      await expectPage(selector).toBeFocused();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await expectPage(remove).toBeFocused();
      await page.keyboard.press("Enter");
      await settings.getByText("No selectors added.").waitFor();
      await expectPage(announcer).toHaveText("Monitored selector rotation.next removed.");
      await expectPage(selector).toBeFocused();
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
