import { chromium, expect as browserExpect } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const origin = "https://fixture.invalid";

let browser;
let script;

beforeAll(async () => {
  const result = await build({
    entryPoints: ["src/client/main.jsx"],
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"development"' },
    loader: { ".css": "empty" },
  });
  script = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true });
}, 30_000);

afterAll(async () => {
  await browser?.close();
});

const emptyOverview = {
  monitoredDomains: 0,
  messageVolume: 0,
  alignedPassRate: null,
  sendingSources: 0,
  authenticityOrigins: {
    authenticallyIncluded: { messageVolume: 0, alignedPassRate: null, sendingSources: 0 },
    operatorIncluded: { messageVolume: 0, alignedPassRate: null, sendingSources: 0 },
    unassessed: { messageVolume: 0, alignedPassRate: null, sendingSources: 0 },
  },
  attention: [],
  recentActivity: [],
};

async function withConsole({ head = "", responses = new Map() }, run) {
  const page = await browser.newPage();
  const requests = [];
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/")) {
      const key = `${request.method()} ${url.pathname}${url.search}`;
      requests.push(key);
      const reply = responses.get(`${url.pathname}${url.search}`);
      if (reply === undefined) return route.abort();
      return route.fulfill(typeof reply === "function" ? reply() : reply);
    }
    if (url.pathname === "/fixture.js") {
      return route.fulfill({ contentType: "text/javascript", body: script });
    }
    if (request.isNavigationRequest()) {
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html lang="en"><head>${head}</head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
      });
    }
    return route.abort();
  });
  try {
    await run(page, requests);
  } finally {
    await page.close();
  }
}

describe("console viewer identity loading", () => {
  it("loads signed-in identity and role on a direct non-overview page without requesting overview", async () => {
    const responses = new Map([
      [
        "/api/v1/viewer",
        {
          json: {
            apiVersion: "v1",
            status: "ok",
            data: { viewer: { identity: "operator@example.invalid", role: "operator" } },
          },
        },
      ],
      ["/api/v1/domains", { json: { apiVersion: "v1", status: "ok", data: { domains: [] } } }],
    ]);

    await withConsole({ responses }, async (page, requests) => {
      await page.goto(`${origin}/domains`);
      await browserExpect(
        page.getByRole("heading", { name: "Monitored domains", exact: true }),
      ).toBeVisible();
      await browserExpect(page.locator("[data-sidebar-identity]")).toHaveText(
        "operator@example.invalid",
      );
      await browserExpect(page.locator("[data-sidebar-role]")).toHaveText("operator");

      expect(requests).toContain("GET /api/v1/viewer");
      expect(requests).not.toContain("GET /api/v1/overview");
    });
  }, 30_000);

  it("preserves demo mode banner and viewer identity on direct non-overview pages without requesting overview", async () => {
    const responses = new Map([
      ["/api/v1/instance", { json: { apiVersion: "v1", status: "ok", data: { demoMode: true } } }],
      [
        "/api/v1/viewer",
        {
          json: {
            apiVersion: "v1",
            status: "ok",
            data: { viewer: { identity: "demo@example.invalid", role: "viewer" } },
          },
        },
      ],
      ["/api/v1/domains", { json: { apiVersion: "v1", status: "ok", data: { domains: [] } } }],
    ]);

    await withConsole(
      { head: '<meta name="trustheader-demo-mode" content="true">', responses },
      async (page, requests) => {
        await page.goto(`${origin}/domains`);
        await browserExpect(page.locator('[data-demo-mode="true"]')).toBeVisible();
        await browserExpect(page.locator('[data-demo-mode="true"]')).toContainText(
          "Fictional evaluation data only",
        );
        await browserExpect(page.locator("[data-sidebar-identity]")).toHaveText(
          "demo@example.invalid",
        );
        await browserExpect(page.locator("[data-sidebar-role]")).toHaveText("viewer");

        expect(requests).toContain("GET /api/v1/instance");
        expect(requests).toContain("GET /api/v1/viewer");
        expect(requests).not.toContain("GET /api/v1/overview");
      },
    );
  }, 30_000);

  it("preserves overview page viewer resolution without an extra viewer request", async () => {
    const responses = new Map([
      [
        "/api/v1/overview",
        {
          json: {
            apiVersion: "v1",
            status: "ok",
            data: {
              overview: emptyOverview,
              viewer: { identity: "admin@example.invalid", role: "admin" },
            },
          },
        },
      ],
    ]);

    await withConsole({ responses }, async (page, requests) => {
      await page.goto(`${origin}/`);
      await browserExpect(page.locator('[data-screen="overview"]')).toBeVisible();
      await browserExpect(page.locator("[data-sidebar-identity]")).toHaveText(
        "admin@example.invalid",
      );
      await browserExpect(page.locator("[data-sidebar-role]")).toHaveText("admin");

      expect(requests).toContain("GET /api/v1/overview");
      expect(requests).not.toContain("GET /api/v1/viewer");
    });
  }, 30_000);

  it("shows Identity unavailable on non-overview pages when the viewer request fails without calling overview", async () => {
    const responses = new Map([
      [
        "/api/v1/viewer",
        {
          status: 503,
          json: {
            apiVersion: "v1",
            status: "error",
            error: { code: "internal-error", message: "Service unavailable" },
          },
        },
      ],
      ["/api/v1/domains", { json: { apiVersion: "v1", status: "ok", data: { domains: [] } } }],
    ]);

    await withConsole({ responses }, async (page, requests) => {
      await page.goto(`${origin}/domains`);
      await browserExpect(
        page.getByRole("heading", { name: "Monitored domains", exact: true }),
      ).toBeVisible();
      await browserExpect(page.locator(".sidebar-footer")).toContainText("Identity unavailable");
      await browserExpect(page.locator("[data-sidebar-identity]")).toHaveCount(0);

      expect(requests).toContain("GET /api/v1/viewer");
      expect(requests).not.toContain("GET /api/v1/overview");
    });
  }, 30_000);
});
