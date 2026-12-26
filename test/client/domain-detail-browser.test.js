import { chromium, expect as browserExpect } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  detail,
  detailApi,
  dmarcExpected,
  dmarcName,
  dmarcObserved,
  domain,
  domainApis,
  fixtureResponse,
  origin,
  recordsPath,
} from "../support/domain-detail-fixture.js";

let browser;
let script;

beforeAll(async () => {
  // Use the actual entry under development React so effect replay exercises the wire, not mocks.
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

async function openFixture(run, mutation = (route) => route.abort()) {
  const page = await browser.newPage();
  const requests = [];
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/")) {
      requests.push(`${request.method()} ${url.pathname}${url.search}`);
      if (request.method() !== "GET") return mutation(route);
      return route.fulfill(fixtureResponse(`${url.pathname}${url.search}`));
    }
    if (url.pathname === "/fixture.js")
      return route.fulfill({ contentType: "text/javascript", body: script });
    if (request.isNavigationRequest())
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html lang="en"><div id="root"></div><script src="/fixture.js"></script></html>',
      });
    return route.abort();
  });
  try {
    await run(page, requests);
  } finally {
    await page.close();
  }
}

const navFor = (page) => page.getByRole("navigation", { name: "Domain sections", exact: true });

// Expected route inventory is independent of the production registry.
const sections = [
  ["", "Records"],
  ["/journey", "Setup journey"],
  ["/spf-activity", "SPF activity"],
  ["/dkim-keys", "DKIM keys"],
  ["/subdomains", "Subdomains"],
  ["/reporters", "Reporters"],
  ["/dependencies", "Dependencies"],
  ["/lockdown", "Non-sending lockdown"],
  ["/tls-policy", "MTA-STS effectiveness"],
  ["/lookalikes", "Lookalikes"],
  ["/bimi", "Hosted BIMI"],
  ["/managed-records", "Managed records and rollback"],
  ["/hosted-spf", "Hosted SPF"],
  ["/probe", "Authentication probe"],
  ["/exit", "Exit and portability"],
];

describe("domain detail in Chromium", () => {
  it("announces copy without moving focus after publishing an automatic hosted target", async () => {
    await openFixture(async (page) => {
      const url = origin + detailApi + "/hosted-spf";
      let published = false;
      const parent = "v=spf1 include:target.example.invalid -all";
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", {
          value: { writeText: async (value) => window.sessionStorage.setItem("clipboard", value) },
        });
      });
      await page.route(url, async (route) => {
        if (route.request().method() === "PUT") {
          published = route.request().postDataJSON().automatic === true;
          return route.fulfill({ json: { status: "ok" } });
        }
        return route.fulfill({
          json: {
            status: "ok",
            data: {
              policyDomain: domain,
              targetName: "target.example.invalid",
              status: published ? "active" : "pending",
              activeRevisionId: published ? "revision" : null,
              parentSpfAfter: published ? parent : null,
            },
          },
        });
      });
      await page.goto(origin + recordsPath + "/hosted-spf");
      const button = page.getByRole("button", { name: "Publish automatic hosted target" });
      await browserExpect(button).toBeVisible();
      await button.click();
      await browserExpect(page.locator('[data-screen="domain-hosted-spf"]')).toHaveAttribute(
        "data-hosted-spf-status",
        "active",
      );
      await browserExpect(button).toHaveCount(0);
      const copy = page.getByRole("button").filter({ hasText: /^Copy value$/u });
      await browserExpect(copy).toHaveAccessibleName(/^Copy value\b/u);
      const status = page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]');
      await browserExpect(status).toBeEmpty();
      await copy.press("Enter");
      const copied = page.getByRole("button").filter({ hasText: /^Copied$/u });
      await browserExpect(copied).toHaveAccessibleName(/^Copied\b/u);
      await browserExpect(copied).toBeFocused();
      await browserExpect(status).toHaveText(/Copied.*Customer SPF after hosted include/u);
      expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(parent);
    });
  }, 30000);
  it("announces search counts in the same status region that was present before navigation", async () => {
    await openFixture(async (page) => {
      await page.route(`${origin}/api/v1/search?q=example`, (route) =>
        route.fulfill({
          json: {
            status: "ok",
            data: {
              query: "example",
              totalResults: 1,
              truncated: true,
              groups: [
                {
                  kind: "domains",
                  label: "Monitored domains",
                  results: [{ label: domain, href: recordsPath, detail: "Monitored domain" }],
                },
                { kind: "sources", label: "Source addresses", results: [] },
                { kind: "selectors", label: "DKIM selectors", results: [] },
                { kind: "reporters", label: "Reporters", results: [] },
                { kind: "reports", label: "Report IDs", results: [] },
              ],
            },
          },
        }),
      );
      await page.goto(`${origin}/search`);
      const query = page.getByRole("searchbox");
      await browserExpect(query).toBeVisible();
      const status = page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]');
      await browserExpect(status).toBeEmpty();
      await status.evaluate((element) => element.setAttribute("data-before-search", "true"));
      await query.fill("example");
      await query.press("Enter");
      await browserExpect(page.getByRole("link", { name: domain, exact: true })).toBeVisible();
      await browserExpect(status).toHaveText(/1 search result\b.*limited/u);
      await browserExpect(status).toHaveAttribute("data-before-search", "true");
    });
  }, 30_000);

  it("reviews CT liveness and dismisses the selected issuance", async () => {
    const path = "/api/v1/domains/" + domain + "/lookalikes",
      id = "a".repeat(32);
    await openFixture(
      async (page, requests) => {
        await page.route(origin + path, (route) =>
          route.fulfill({
            json: {
              status: "ok",
              data: {
                findings: [{ id, candidate: "similar.invalid", mx: 1, a: 0, spf: null, dmarc: 1 }],
              },
            },
          }),
        );
        await page.goto(origin + recordsPath + "/lookalikes");
        await browserExpect(
          page.getByRole("heading", { level: 1, name: "Lookalike certificates" }),
        ).toBeVisible();
        await browserExpect(
          page.getByRole("heading", { level: 2, name: "similar.invalid" }),
        ).toBeVisible();
        await browserExpect(
          page.getByText(/MX present.*A absent.*SPF unknown.*DMARC present/),
        ).toBeVisible();
        await page.getByRole("button", { name: "Dismiss certificate for similar.invalid" }).click();
        await browserExpect(page.getByText("No open findings.")).toBeVisible();
        expect(requests).toContain("POST " + path + "/" + id + "/dismiss");
      },
      (route) => route.fulfill({ json: { status: "ok", data: { dismissed: true } } }),
    );
  }, 30000);
  it("loads Records without duplicate API requests", async () => {
    await openFixture(async (page, requests) => {
      await page.goto(`${origin}${recordsPath}`);
      await browserExpect(
        page.getByRole("heading", { name: `DNS records for ${domain}` }),
      ).toBeVisible();
      await browserExpect(page.getByText("Preview only", { exact: true })).toBeVisible();
      await browserExpect(
        page.getByRole("heading", { name: "Prepare an MTA-STS testing policy" }),
      ).toBeVisible();
      await browserExpect(page.locator("[data-sidebar-identity]")).toHaveText(
        "operator@example.invalid",
      );
      await browserExpect(page.locator("[data-sidebar-role]")).toHaveText("operator");
      const counts = Object.fromEntries(
        requests.map((request) => [request, requests.filter((item) => item === request).length]),
      );
      expect(Object.keys(counts).length).toBeGreaterThan(0);
      expect(counts[`GET ${detailApi}`], "the Records request must occur exactly once").toBe(1);
      await browserExpect(page.getByText("Latest grade: B", { exact: true })).toBeVisible();
      expect(requests.toSorted()).toEqual(
        Object.values(domainApis)
          .map((path) => `GET ${path}`)
          .toSorted(),
      );
    });
  }, 30_000);

  it("keeps the same return links and exactly one active section on every detail route", async () => {
    await openFixture(async (page) => {
      await page.goto(`${origin}${recordsPath}/subdomains`);
      await browserExpect(
        page.getByRole("heading", { name: "No subdomains observed" }),
      ).toBeVisible();
      const nav = navFor(page);
      await browserExpect(
        page.getByRole("button", { name: "Show later domain sections" }),
      ).toBeVisible();
      await browserExpect(
        nav.getByRole("link", { name: "Subdomains", exact: true }),
      ).toHaveAttribute("aria-current", "page");
      await nav.getByRole("link", { name: "Records", exact: true }).click();
      await browserExpect(
        page.getByRole("heading", { name: `DNS records for ${domain}` }),
      ).toBeVisible();
      for (const [suffix, active] of sections) {
        await page.goto(`${origin}${recordsPath}${suffix}`);
        await browserExpect(nav.getByRole("link")).toHaveText(sections.map(([, label]) => label));
        await browserExpect(nav.locator('a[aria-current="page"]')).toHaveText(active);
        await browserExpect(nav.getByRole("link", { name: active, exact: true })).toHaveAttribute(
          "href",
          `${recordsPath}${suffix}`,
        );
        await browserExpect(
          page.getByRole("link", { name: "Back to domains", exact: true }),
        ).toHaveAttribute("href", "/domains");
      }
    });
  }, 60_000);

  it("copies distinct DNS evidence and shows pending and terminal Verify feedback", async () => {
    const answer = Promise.withResolvers();
    await openFixture(
      async (page, requests) => {
        // Fake only the external clipboard, so the test never changes the operator's clipboard.
        await page.addInitScript(() => {
          Object.defineProperty(navigator, "clipboard", {
            value: {
              writeText: async (value) => window.sessionStorage.setItem("clipboard", value),
            },
          });
        });
        try {
          await page.goto(`${origin}${recordsPath}`);
          const table = page.getByRole("table", { name: "Required DNS records", exact: true });
          const row = table.getByRole("row").filter({ hasText: dmarcName });
          await browserExpect(row.getByText(dmarcObserved, { exact: true })).toBeVisible();
          await browserExpect(row.getByText(dmarcExpected, { exact: true })).toBeVisible();
          const address = page.getByRole("button", {
            name: "Copy value for report address",
            exact: true,
          });
          await browserExpect(address).toHaveText("Copy value");
          await address.click();
          expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(
            detail.reportAddress,
          );
          await browserExpect(
            page.getByRole("button", { name: "Copied value for report address", exact: true }),
          ).toHaveText("Copied");
          const observed = row.getByRole("button", {
            name: `Copy value for ${dmarcName} (observed 1)`,
            exact: true,
          });
          await browserExpect(observed).toHaveText("Copy value");
          await observed.click();
          expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(
            dmarcObserved,
          );
          const expected = row.getByRole("button", {
            name: `Copy value for ${dmarcName} (expected)`,
            exact: true,
          });
          await browserExpect(expected).toHaveText("Copy value");
          await expected.click();
          expect(await page.evaluate(() => sessionStorage.getItem("clipboard"))).toBe(
            dmarcExpected,
          );

          const verify = page.getByRole("button", { name: `Verify DNS now for ${domain}` });
          await browserExpect(verify).toHaveText("Verify DNS now");
          await verify.click();
          const checking = page.getByRole("button", {
            name: `Checking DNS… for ${domain}`,
            exact: true,
          });
          await browserExpect(checking).toBeDisabled();
          await browserExpect(checking).toHaveText("Checking DNS…");
          answer.resolve();
          await browserExpect(
            page
              .locator("[data-sonner-toast]")
              .getByText("DNS check complete. Some records still need attention."),
          ).toBeVisible();

          const danger = page.getByRole("region", { name: "Remove monitored domain" });
          await browserExpect(danger.getByRole("button", { name: "Remove domain" })).toBeVisible();
          await browserExpect(
            danger.getByRole("button", { name: `Verify DNS now for ${domain}` }),
          ).toHaveCount(0);
          await danger.getByRole("button", { name: "Remove domain" }).click();
          const confirmation = page.getByRole("alertdialog", { name: "Remove monitored domain" });
          await browserExpect(confirmation).toBeFocused();
          await confirmation.getByRole("button", { name: "Cancel" }).click();
          expect(requests.filter((item) => !item.startsWith("GET "))).toEqual([
            `POST ${detailApi}/verify`,
          ]);
        } finally {
          answer.resolve();
        }
      },
      async (route) => {
        if (
          route.request().method() !== "POST" ||
          new URL(route.request().url()).pathname !== `${detailApi}/verify`
        )
          return route.abort();
        await answer.promise;
        return route.fulfill({
          json: { status: "ok", data: { verification: detail.verification } },
        });
      },
    );
  }, 30_000);
});
