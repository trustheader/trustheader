import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect as browserExpect } from "@playwright/test";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build, preview } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleDomainsRequest } from "../../src/api/domains.ts";

const observedAt = "2026-10-10T11:24:00.000Z";
const outDir = mkdtempSync(join(tmpdir(), "inventory-filter-sort-"));
let server;
let browser;
let origin;

beforeAll(async () => {
  const config = { configFile: false, logLevel: "error", build: { outDir } };
  await build({ ...config, plugins: [tailwindcss(), react()] });
  server = await preview({ ...config, preview: { host: "127.0.0.1", port: 0 } });
  const address = server.httpServer.address();
  if (!address || typeof address === "string" || address.address !== "127.0.0.1") {
    throw new Error("Expected loopback preview");
  }
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    await server?.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

const fixtureDomains = [
  {
    domain: "delta.example.invalid",
    isActive: true,
    ingestMode: "per-zone",
    health: {
      status: "verified",
      observedAt,
      isStale: false,
      staleAfterHours: 36,
      actionNeededCount: 0,
      uncheckedCount: 0,
    },
  },
  {
    domain: "bravo.example.invalid",
    isActive: false,
    ingestMode: "per-zone",
    health: null,
  },
  {
    domain: "charlie.example.invalid",
    isActive: true,
    ingestMode: "central",
    health: {
      status: "incomplete",
      observedAt,
      isStale: false,
      staleAfterHours: 36,
      actionNeededCount: 2,
      uncheckedCount: 0,
    },
  },
  {
    domain: "alpha.example.invalid",
    isActive: true,
    ingestMode: "central",
    health: {
      status: "verified",
      observedAt,
      isStale: true,
      staleAfterHours: 36,
      actionNeededCount: 0,
      uncheckedCount: 0,
    },
  },
];

const originCounts = { authenticallyIncluded: 10, operatorIncluded: 0, unassessed: 0 };

const fixtureEntities = [
  {
    key: "catalogue:delta-relay",
    name: "Delta Relay",
    attribution: "catalogue",
    weak: false,
    decision: "authorized",
    proposedDecision: null,
    decisionConflict: null,
    messageCount: 400,
    compliancePercent: 99.5,
    authenticityOrigins: originCounts,
    showAddressesByDefault: false,
    addresses: [
      {
        ip: "192.0.2.10",
        ptr: "relay-delta.example.invalid",
        asn: 64501,
        networkOperator: "Example Carrier",
        firstSeen: observedAt,
        lastSeen: observedAt,
        messageCount: 400,
        passingMessages: 398,
        authenticityOrigins: originCounts,
      },
    ],
  },
  {
    key: "domain:alpha.example.invalid",
    name: "Alpha Mailer",
    attribution: "ptr-base-domain",
    weak: false,
    decision: "uncategorized",
    proposedDecision: null,
    decisionConflict: null,
    messageCount: 1200,
    compliancePercent: 45.0,
    authenticityOrigins: originCounts,
    showAddressesByDefault: true,
    addresses: [
      {
        ip: "198.51.100.20",
        ptr: "mx-alpha.example.invalid",
        asn: 64512,
        networkOperator: "Fictional Transit",
        firstSeen: observedAt,
        lastSeen: observedAt,
        messageCount: 1200,
        passingMessages: 540,
        authenticityOrigins: originCounts,
      },
    ],
  },
  {
    key: "catalogue:charlie-bulk",
    name: "Charlie Sender",
    attribution: "catalogue",
    weak: false,
    decision: "unauthorized",
    proposedDecision: null,
    decisionConflict: "Addresses under this source carry conflicting decisions.",
    messageCount: 50,
    compliancePercent: 0,
    authenticityOrigins: originCounts,
    showAddressesByDefault: true,
    addresses: [
      {
        ip: "203.0.113.30",
        ptr: null,
        asn: null,
        networkOperator: null,
        firstSeen: observedAt,
        lastSeen: observedAt,
        messageCount: 50,
        passingMessages: 0,
        authenticityOrigins: originCounts,
      },
    ],
  },
  {
    key: "asn:64500",
    name: "Bravo Idle Network",
    attribution: "asn-weak",
    weak: true,
    decision: "forwarder",
    proposedDecision: null,
    decisionConflict: null,
    messageCount: 0,
    compliancePercent: null,
    authenticityOrigins: { authenticallyIncluded: 0, operatorIncluded: 0, unassessed: 0 },
    showAddressesByDefault: true,
    addresses: [
      {
        ip: "2001:db8::40",
        ptr: null,
        asn: 64500,
        networkOperator: "Bravo Transit",
        firstSeen: observedAt,
        lastSeen: null,
        messageCount: 0,
        passingMessages: 0,
        authenticityOrigins: { authenticallyIncluded: 0, operatorIncluded: 0, unassessed: 0 },
      },
    ],
  },
];

async function withConsole(path, width, body, domainsResponse) {
  const page = await browser.newPage({
    viewport: { width, height: 844 },
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(8_000);
  await page.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    if (url.pathname === "/api/v1/instance") {
      return route.fulfill({ json: { apiVersion: "v1", status: "ok", data: { demoMode: false } } });
    }
    if (url.pathname === "/api/v1/domains") {
      return route.fulfill(
        domainsResponse ?? {
          json: { apiVersion: "v1", status: "ok", data: { domains: fixtureDomains } },
        },
      );
    }
    if (url.pathname === "/api/v1/source-entities") {
      return route.fulfill({
        json: {
          apiVersion: "v1",
          status: "ok",
          data: { entities: fixtureEntities, truncated: false },
        },
      });
    }
    if (url.pathname === "/api/v1/sources/onboarding") {
      return route.fulfill({ json: { apiVersion: "v1", status: "ok", data: { onboarding: [] } } });
    }
    return route.abort();
  });
  try {
    await page.goto(`${origin}${path}`);
    await body(page);
  } finally {
    await page.close();
  }
}

async function expectNoHorizontalOverflow(page) {
  const overflow = await page.evaluate(() => {
    const root = document.documentElement;
    const main = document.getElementById("main-content");
    return {
      root: Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth,
      main: main ? main.scrollWidth - main.clientWidth : 0,
    };
  });
  expect(overflow.root, "document horizontal overflow").toBeLessThanOrEqual(0);
  expect(overflow.main, "main content horizontal overflow").toBeLessThanOrEqual(0);
}

describe("monitored domains local filtering and sorting", () => {
  it("filters by domain name, status, and health, sorts rows, and recovers from no-match", async () => {
    await withConsole("/domains", 1280, async (page) => {
      const list = page.locator('[data-v2-list="domains"]');
      const table = list.getByRole("table", { name: "Monitored domains and their DNS health" });
      await browserExpect(table).toBeVisible({ timeout: 12_000 });

      const rowNames = () =>
        table
          .locator("tbody th[scope='row'] a")
          .allTextContents()
          .then((names) => names.map((n) => n.trim()));

      expect(await rowNames()).toEqual([
        "alpha.example.invalid",
        "bravo.example.invalid",
        "charlie.example.invalid",
        "delta.example.invalid",
      ]);
      await browserExpect(table.getByRole("columnheader", { name: "Domain" })).toHaveAttribute(
        "aria-sort",
        "ascending",
      );
      await browserExpect(list).toContainText("Showing 4 of 4 domains");

      const search = list.getByRole("searchbox", { name: "Filter domains" });
      const status = list.getByRole("combobox", { name: "Status" });
      const health = list.getByRole("combobox", { name: "Health" });
      const sort = list.getByRole("combobox", { name: "Sort by" });

      await search.fill("  CHARLIE ");
      expect(await rowNames()).toEqual(["charlie.example.invalid"]);
      await browserExpect(list).toContainText("Showing 1 of 4 domains");

      await search.fill("");
      await status.selectOption("inactive");
      expect(await rowNames()).toEqual(["bravo.example.invalid"]);

      await status.selectOption("active");
      await health.selectOption("needs-attention");
      expect(await rowNames()).toEqual(["alpha.example.invalid", "charlie.example.invalid"]);

      await health.selectOption("healthy");
      expect(await rowNames()).toEqual(["delta.example.invalid"]);

      await status.selectOption("all");
      await health.selectOption("all");

      await sort.selectOption("domain-desc");
      expect(await rowNames()).toEqual([
        "delta.example.invalid",
        "charlie.example.invalid",
        "bravo.example.invalid",
        "alpha.example.invalid",
      ]);
      await browserExpect(table.getByRole("columnheader", { name: "Domain" })).toHaveAttribute(
        "aria-sort",
        "descending",
      );

      await sort.selectOption("health-attention");
      expect(await rowNames()).toEqual([
        "charlie.example.invalid",
        "alpha.example.invalid",
        "bravo.example.invalid",
        "delta.example.invalid",
      ]);
      await browserExpect(table.getByRole("columnheader", { name: "Health" })).toHaveAttribute(
        "aria-sort",
        "ascending",
      );

      await sort.selectOption("status-active");
      expect(await rowNames()).toEqual([
        "alpha.example.invalid",
        "charlie.example.invalid",
        "delta.example.invalid",
        "bravo.example.invalid",
      ]);
      await browserExpect(table.getByRole("columnheader", { name: "Status" })).toHaveAttribute(
        "aria-sort",
        "ascending",
      );

      await search.fill("nonexistent-domain");
      await browserExpect(table).toHaveCount(0);
      const empty = list.getByRole("status");
      await browserExpect(empty).toContainText("No monitored domains match these filters");
      const clearButton = empty.getByRole("button", { name: "Clear filters" });
      await clearButton.press("Enter");

      await browserExpect(search).toBeFocused();
      await browserExpect(search).toHaveValue("");
      await browserExpect(status).toHaveValue("all");
      await browserExpect(health).toHaveValue("all");
      await browserExpect(table.locator("tbody tr")).toHaveCount(4);
    });
  }, 30_000);

  it("shows and sorts the observed DMARC policy returned by the domain list API", async () => {
    const tenantId = "tenant-fixture";
    const policies = new Map([
      ["delta.example.invalid", "none"],
      ["charlie.example.invalid", "quarantine"],
      ["alpha.example.invalid", "reject"],
    ]);
    const response = await handleDomainsRequest(
      new Request("https://dashboard.example.invalid/api/v1/domains", {
        headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
      }),
      {
        accessEnvironment: {
          ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
          ACCESS_POLICY_AUD: "a".repeat(32),
        },
        accessVerification: { verifyToken: async () => ({ sub: "fixture-user" }) },
        tenantId,
        reportingDomain: "reports.example.invalid",
        domains: {
          list: async () =>
            fixtureDomains.map(({ domain, ingestMode, isActive }) => ({
              tenant_id: tenantId,
              domain,
              ingest_mode: ingestMode,
              is_active: isActive ? 1 : 0,
              added_at: observedAt,
              report_token: "b".repeat(48),
            })),
        },
        snapshots: {
          async latest(_tenantId, domain) {
            const policy = policies.get(domain);
            if (policy === undefined) return null;
            return {
              tenantId,
              domain,
              observedAt,
              records: [
                {
                  recordKind: "dmarc",
                  recordType: "TXT",
                  lookupName: `_dmarc.${domain}`,
                  state: "present",
                  value: `v=DMARC1; p=${policy}`,
                },
              ],
            };
          },
        },
      },
    );
    expect(response.status).toBe(200);
    await withConsole(
      "/domains",
      1280,
      async (page) => {
        const list = page.getByRole("region", { name: "Monitored domains", exact: true });
        const table = list.getByRole("table");
        const policyHeader = table.getByRole("columnheader", { name: "DMARC policy" });
        await browserExpect(policyHeader).toBeVisible();

        for (const [domain, policy] of [...policies, ["bravo.example.invalid", "Unknown"]]) {
          const row = table
            .getByRole("row")
            .filter({ has: page.getByRole("rowheader", { name: domain }) });
          await browserExpect(row.getByRole("cell", { name: policy, exact: true })).toBeVisible();
        }

        await list
          .getByRole("combobox", { name: "Sort by" })
          .selectOption({ label: "DMARC policy (none first)" });
        await browserExpect(policyHeader).toHaveAttribute("aria-sort", "ascending");
        await browserExpect(table.getByRole("rowheader")).toHaveText([
          "delta.example.invalid",
          "charlie.example.invalid",
          "alpha.example.invalid",
          "bravo.example.invalid",
        ]);
      },
      { json: await response.json() },
    );
  }, 30_000);

  it("fits 390px phone viewport without horizontal overflow when filtering and clearing", async () => {
    await withConsole("/domains", 390, async (page) => {
      const list = page.locator('[data-v2-list="domains"]');
      const search = list.getByRole("searchbox", { name: "Filter domains" });
      await browserExpect(search).toBeVisible({ timeout: 12_000 });
      await expectNoHorizontalOverflow(page);

      await search.fill("missing");
      await browserExpect(list.getByRole("status")).toContainText(
        "No monitored domains match these filters",
      );
      await expectNoHorizontalOverflow(page);

      await list.getByRole("button", { name: "Clear filters" }).first().click();
      await browserExpect(list.locator("tbody tr")).toHaveCount(4);
      await expectNoHorizontalOverflow(page);
    });
  }, 30_000);
});

describe("named sending sources local filtering and sorting", () => {
  it("filters by name and address evidence, filters by status, sorts rows, preserves selection, and recovers from no-match", async () => {
    await withConsole("/sources", 1280, async (page) => {
      const section = page
        .getByRole("heading", { name: "Sending sources" })
        .locator("xpath=ancestor::section[1]");
      const table = section.getByRole("table", { name: "Named sending sources" });
      await browserExpect(table).toBeVisible({ timeout: 12_000 });

      const rowNames = () =>
        table
          .locator("tbody th[scope='row'] strong")
          .allTextContents()
          .then((names) => names.map((n) => n.trim()));

      expect(await rowNames()).toEqual([
        "Alpha Mailer",
        "Bravo Idle Network",
        "Charlie Sender",
        "Delta Relay",
      ]);
      await browserExpect(table.getByRole("columnheader", { name: "Source" })).toHaveAttribute(
        "aria-sort",
        "ascending",
      );
      await browserExpect(section).toContainText("Showing 4 of 4 sending sources");

      const search = section.getByRole("searchbox", { name: "Filter sources" });
      const status = section.getByRole("combobox", { name: "Status" });
      const sort = section.getByRole("combobox", { name: "Sort by" });

      // Search by name, IP, PTR, operator, and ASN
      await search.fill("198.51.100.20");
      expect(await rowNames()).toEqual(["Alpha Mailer"]);

      await search.fill("relay-delta.example.invalid");
      expect(await rowNames()).toEqual(["Delta Relay"]);

      await search.fill("Fictional Transit");
      expect(await rowNames()).toEqual(["Alpha Mailer"]);

      await search.fill("AS64500");
      expect(await rowNames()).toEqual(["Bravo Idle Network"]);

      await search.fill("");

      // Filter by status/decision
      await status.selectOption("needs-review");
      expect(await rowNames()).toEqual(["Alpha Mailer", "Charlie Sender"]);

      await status.selectOption("conflict");
      expect(await rowNames()).toEqual(["Charlie Sender"]);

      await status.selectOption("authorized");
      expect(await rowNames()).toEqual(["Delta Relay"]);

      await status.selectOption("all");

      // Sorting
      await sort.selectOption("volume-desc");
      expect(await rowNames()).toEqual([
        "Alpha Mailer",
        "Delta Relay",
        "Charlie Sender",
        "Bravo Idle Network",
      ]);
      await browserExpect(table.getByRole("columnheader", { name: "Volume" })).toHaveAttribute(
        "aria-sort",
        "descending",
      );

      await sort.selectOption("compliance-asc");
      expect(await rowNames()).toEqual([
        "Charlie Sender",
        "Alpha Mailer",
        "Delta Relay",
        "Bravo Idle Network",
      ]);
      await browserExpect(table.getByRole("columnheader", { name: "Compliance" })).toHaveAttribute(
        "aria-sort",
        "ascending",
      );

      await sort.selectOption("compliance-desc");
      expect(await rowNames()).toEqual([
        "Delta Relay",
        "Alpha Mailer",
        "Charlie Sender",
        "Bravo Idle Network",
      ]);
      await browserExpect(table.getByRole("columnheader", { name: "Compliance" })).toHaveAttribute(
        "aria-sort",
        "descending",
      );

      await sort.selectOption("status-review");
      expect(await rowNames()).toEqual([
        "Charlie Sender",
        "Alpha Mailer",
        "Delta Relay",
        "Bravo Idle Network",
      ]);
      await browserExpect(table.getByRole("columnheader", { name: "Status" })).toHaveAttribute(
        "aria-sort",
        "ascending",
      );

      // Selection survives filtering and no-match recovery
      const alphaBox = table.getByRole("checkbox", { name: "Select source Alpha Mailer" });
      await alphaBox.click();
      await browserExpect(alphaBox).toBeChecked();

      await search.fill("no-matching-source");
      await browserExpect(table).toHaveCount(0);
      const empty = section.getByRole("status");
      await browserExpect(empty).toContainText("No sending sources match these filters");

      await empty.getByRole("button", { name: "Clear filters" }).press("Enter");
      await browserExpect(search).toBeFocused();
      await browserExpect(search).toHaveValue("");
      await browserExpect(status).toHaveValue("all");
      await browserExpect(table.locator("tbody tr")).toHaveCount(4);
      await browserExpect(
        table.getByRole("checkbox", { name: "Select source Alpha Mailer" }),
      ).toBeChecked();
    });
  }, 30_000);

  it("fits 390px phone viewport without horizontal overflow when filtering and clearing", async () => {
    await withConsole("/sources", 390, async (page) => {
      const section = page
        .getByRole("heading", { name: "Sending sources" })
        .locator("xpath=ancestor::section[1]");
      const search = section.getByRole("searchbox", { name: "Filter sources" });
      await browserExpect(search).toBeVisible({ timeout: 12_000 });
      await expectNoHorizontalOverflow(page);

      await search.fill("missing");
      await browserExpect(section.getByRole("status")).toContainText(
        "No sending sources match these filters",
      );
      await expectNoHorizontalOverflow(page);

      await section.getByRole("button", { name: "Clear filters" }).first().click();
      await browserExpect(section.locator("tbody tr")).toHaveCount(4);
      await expectNoHorizontalOverflow(page);
    });
  }, 30_000);
});
