import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect as browserExpect } from "@playwright/test";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build, preview } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  phoneDomain,
  phoneReporter,
  phoneSource,
  routePhoneConsole,
} from "../support/phone-console-fixture.js";

const outDir = mkdtempSync(join(tmpdir(), "phone-console-"));
let server;
let browser;
let origin;

beforeAll(async () => {
  // Use the same HTML, lazy routes, CSS and library components as the console.
  // Bundle them once: every page here starts cold, and a development server makes
  // each one fetch and parse the unbundled dependencies again.
  const config = { configFile: false, logLevel: "error", build: { outDir } };
  await build({ ...config, plugins: [tailwindcss(), react()] });
  server = await preview({ ...config, preview: { host: "127.0.0.1", port: 0 } });
  const address = server.httpServer.address();
  if (!address || typeof address === "string" || address.address !== "127.0.0.1") {
    throw new Error("Expected loopback preview");
  }
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({
    channel: process.env.CI && !existsSync(chromium.executablePath()) ? "chrome" : undefined,
  });
}, 60_000);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    await server?.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

async function withPage(width, body) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: "block" });
  const blocked = await routePhoneConsole(page.context(), origin);
  page.setDefaultTimeout(8_000);
  try {
    await body(page);
    expect(blocked).toEqual([]);
  } finally {
    await page.close();
  }
}

async function open(page, path, ready) {
  const response = await page.goto(`${origin}${path}`);
  expect(response?.ok()).toBe(true);
  await browserExpect(ready).toBeVisible({ timeout: 12_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function expectNoPageScroll(page) {
  const overflow = await page.evaluate(() => {
    const root = document.documentElement;
    const main = document.getElementById("main-content");
    return {
      root: Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth,
      main: main.scrollWidth - main.clientWidth,
    };
  });
  expect(overflow.root, "document horizontal overflow").toBeLessThanOrEqual(0);
  expect(overflow.main, "main content horizontal overflow").toBeLessThanOrEqual(0);
}

async function expectCard(page, row, secondLine, subject) {
  const cells = row.locator(":scope > th, :scope > td");
  const first = await cells.first().boundingBox();
  const next = await cells.nth(secondLine).boundingBox();
  expect(first?.width, `${subject} identity width`).toBeGreaterThan(0);
  expect(next?.width, `${subject} fields width`).toBeGreaterThan(0);
  expect(next.y, `${subject} fields must sit below the identity`).toBeGreaterThanOrEqual(
    first.y + first.height - 1,
  );
  const geometry = await row.evaluate((element) => {
    const list = element.closest("table").parentElement;
    return {
      rowWidth: element.getBoundingClientRect().width,
      clientWidth: document.documentElement.clientWidth,
      listOverflow: list.scrollWidth - list.clientWidth,
      cells: [...element.cells].map((cell) => {
        const { left, right, width } = cell.getBoundingClientRect();
        return { left, right, width };
      }),
    };
  });
  expect(first.width, `${subject} identity spans the card`).toBeGreaterThan(geometry.rowWidth / 2);
  expect(
    geometry.listOverflow,
    `${subject} must not need a local sideways swipe`,
  ).toBeLessThanOrEqual(0);
  for (const cell of geometry.cells) {
    expect(cell.width).toBeGreaterThan(0);
    expect(cell.left).toBeGreaterThanOrEqual(0);
    expect(cell.right).toBeLessThanOrEqual(geometry.clientWidth);
  }
  await expectNoPageScroll(page);
}

it("shows DNS Health and the domain actions in the same 390px card", async () => {
  await withPage(390, async (page) => {
    const list = page.locator('[data-v2-list="domains"]');
    const identity = list.getByRole("link", { name: phoneDomain, exact: true });
    await open(page, "/domains", identity);
    const row = list.locator("tbody tr").filter({
      has: page.getByRole("link", { name: phoneDomain, exact: true }),
    });
    await expectCard(page, row, 1, "Domain card");
    for (const label of ["Routing", "Status", "Health", "Actions"]) {
      await browserExpect(row.getByText(label, { exact: true })).toBeVisible();
    }
    await browserExpect(row.locator(":scope > td").first()).toContainText("Central routing");
    await browserExpect(row.getByText("Active", { exact: true })).toBeVisible();
    const chip = row.locator("[data-domain-health-chip]");
    await browserExpect(chip).toBeVisible();
    await browserExpect(chip).toContainText("Check is stale");
    const details = row.locator("summary");
    await details.press("Enter");
    const health = row.getByRole("group", { name: "Domain health: Check is stale", exact: true });
    await browserExpect(health.getByText("2 records need action", { exact: true })).toBeVisible();
    await browserExpect(
      health.getByText("1 record could not be checked", { exact: true }),
    ).toBeVisible();
    for (const [label, href] of [
      ["Records", `/domains/${phoneDomain}`],
      ["Reports", `/reports?policyDomain=${phoneDomain}`],
      ["Assessments", `/assessments?policyDomain=${phoneDomain}`],
    ]) {
      const link = row.getByRole("link", { name: label, exact: true });
      await browserExpect(link).toHaveCount(1);
      await browserExpect(link).toHaveAttribute("href", href);
    }
    const verify = row.getByRole("button", {
      name: `Verify DNS for ${phoneDomain}: Check is stale`,
    });
    await browserExpect(verify).toHaveCount(1);
    await browserExpect(verify).toBeVisible();
    await page.keyboard.press("Tab");
    await browserExpect(row.getByRole("link", { name: "Records", exact: true })).toBeFocused();
    await expectCard(page, row, 1, "Domain card with expanded health");
  });
}, 30_000);

it("stacks both populated Overview stat strips at 390px", async () => {
  await withPage(390, async (page) => {
    const primary = page.locator('[data-v2-stat-strip="overview-primary"]');
    const inclusion = page.locator('[data-v2-stat-strip="overview-inclusion"]');
    await open(page, "/", inclusion.getByText("Authentically included", { exact: true }));
    for (const [strip, count] of [
      [inclusion, 3],
      [primary, 4],
    ]) {
      const cards = strip.locator(":scope > *");
      await browserExpect(cards).toHaveCount(count);
      const boxes = await cards.evaluateAll((nodes) =>
        nodes.map((node) => {
          const { left, right, top, bottom } = node.getBoundingClientRect();
          return { left, right, top, bottom };
        }),
      );
      for (const [index, box] of boxes.entries()) {
        expect(box.right - box.left, "stat card must have width").toBeGreaterThan(0);
        expect(box.right, "each stat gets the whole strip width").toBe(boxes[0].right);
        if (index > 0)
          expect(box.top, "stat cards stack").toBeGreaterThanOrEqual(boxes[index - 1].bottom - 1);
      }
    }
    await browserExpect(inclusion.getByText("987,654", { exact: true })).toBeVisible();
    await browserExpect(inclusion.getByText("16", { exact: true })).toBeVisible();
    await browserExpect(inclusion.getByText("20", { exact: true })).toBeVisible();
    await expectNoPageScroll(page);
  });
}, 30_000);

it("puts a named source's evidence and one Decision control in the same 390px card", async () => {
  await withPage(390, async (page) => {
    const inventory = page.getByRole("table", { name: "Named sending sources" });
    await open(page, "/sources", inventory.getByText(phoneSource, { exact: true }));
    const row = inventory.locator("tbody tr").filter({ hasText: phoneSource });
    await expectCard(page, row, 1, "Named source card");
    await browserExpect(row.getByText("987,690 messages", { exact: true })).toBeVisible();
    await browserExpect(row.getByText("97.4%", { exact: true })).toBeVisible();
    const decision = row.getByRole("combobox", {
      name: "Decision for Example regional sending service",
      exact: true,
    });
    await browserExpect(decision).toHaveCount(1);
    await browserExpect(decision).toHaveValue("uncategorized");
    await row.locator("summary").press("Enter");
    const address = row.getByRole("link", { name: "2001:db8::23", exact: true });
    await browserExpect(address).toHaveCount(1);
    await browserExpect(address).toBeVisible();
    await page.keyboard.press("Tab");
    await browserExpect(
      row.getByRole("checkbox", { name: "Select address 2001:db8::23", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await browserExpect(address).toBeFocused();
    await page.keyboard.press("Tab");
    await browserExpect(decision).toBeFocused();
    await expectCard(page, row, 1, "Named source card with expanded evidence");
    await browserExpect(inventory.locator("tbody tr")).toHaveCount(2);
    await browserExpect(row.getByText("Unassessed:", { exact: true })).toHaveCount(2);
    const legend = page.getByRole("region", { name: "How reports were included", exact: true });
    await browserExpect(legend).toBeVisible();
    await browserExpect(legend).toHaveCount(1);
    await browserExpect(legend).toContainText("this does not verify the receipt");
    await browserExpect(inventory).not.toContainText("does not make their receipt authentic");
    await browserExpect(inventory).not.toContainText("report inclusion origin", {
      ignoreCase: true,
    });
  });
}, 30_000);

it("keeps the exact Reports count and keyboard receipt action at 390px", async () => {
  await withPage(390, async (page) => {
    const row = page.locator('tr[data-report-row="301"]');
    await open(
      page,
      `/reports?policyDomain=${phoneDomain}`,
      row.getByText(phoneReporter, { exact: true }),
    );
    await expectCard(page, row, 1, "Report card");
    await browserExpect(row.getByText("4,312", { exact: true })).toBeVisible();
    await browserExpect(
      row.getByText("1 parse warning · Medium · Archived", { exact: true }),
    ).toBeVisible();
    const button = row.getByRole("button", { name: "Receipt evidence", exact: true });
    await browserExpect(button).toHaveCount(1);
    const label = await button.getByText("Receipt evidence", { exact: true }).boundingBox();
    expect(
      label?.width,
      "receipt button's text is visibly rendered, not screen-reader only",
    ).toBeGreaterThan(1);
    await button.press("Enter");
    const evidence = page.locator("#report-evidence-detail");
    await browserExpect(evidence.getByText("Recorded at receipt", { exact: true })).toBeVisible();
    await browserExpect(evidence).toBeFocused();
    await expectNoPageScroll(page);
    await page.keyboard.press("Escape");
    await browserExpect(evidence).toHaveCount(0);
    await browserExpect(button).toBeFocused();
  });
}, 30_000);

it.each([768, 1450])(
  "keeps the comparison tables and sorted period header at %ipx",
  async (width) => {
    await withPage(width, async (page) => {
      const domains = page.getByRole("table", { name: "Monitored domains and their DNS health" });
      const reports = page.getByRole("table", {
        name: "Ingested reports, newest report period first",
      });
      const sources = page.getByRole("table", { name: "Named sending sources" });
      for (const [path, table, expectedColumns] of [
        ["/domains", domains, ["Domain", "Routing", "Status", "DMARC policy", "Health", "Actions"]],
        [`/reports?policyDomain=${phoneDomain}`, reports, 5],
        ["/sources", sources, 7],
      ]) {
        const rows = table.locator("tbody tr");
        await open(page, path, rows.first());
        const headers = browserExpect(table.getByRole("columnheader"));
        if (typeof expectedColumns === "number") {
          await headers.toHaveCount(expectedColumns);
        } else {
          await headers.toHaveText(expectedColumns);
        }
        const cells = rows.first().locator(":scope > th, :scope > td");
        const first = await cells.first().boundingBox();
        const second = await cells.nth(1).boundingBox();
        expect(second.x).toBeGreaterThan(first.x);
        expect(Math.abs(second.y - first.y)).toBeLessThanOrEqual(1);
      }
      if (width === 768) {
        const scroller = page.getByRole("region", {
          name: "Scrollable sending sources",
          exact: true,
        });
        expect(
          await scroller.evaluate((node) => node.scrollWidth - node.clientWidth),
        ).toBeGreaterThan(0);
        await scroller.focus();
        await browserExpect(scroller).toBeFocused();
      }
      await open(
        page,
        `/reports?policyDomain=${phoneDomain}`,
        reports.getByRole("columnheader", { name: "Report period" }),
      );
      await browserExpect(
        reports.getByRole("columnheader", { name: "Report period" }),
      ).toHaveAttribute("aria-sort", "descending");
    });
  },
  30_000,
);

it("opens a report beyond the first archive page and pages its retained records", async () => {
  await withPage(390, async (page) => {
    const olderReport = {
      id: 100,
      reportType: "dmarc-aggregate",
      policyDomain: phoneDomain,
      periodStart: 1,
      periodEnd: 2,
      receivedAt: "2026-08-18T12:00:00.000Z",
      recordCount: 26,
    };
    const ok = (route, data) => route.fulfill({ json: { apiVersion: "v1", status: "ok", data } });
    await page.route(/\/api\/v1\/reports\?/u, (route) => {
      const { searchParams } = new URL(route.request().url());
      expect(searchParams.get("policyDomain")).toBe(phoneDomain);
      expect(searchParams.get("limit")).toBe("100");
      return searchParams.get("cursor") === "older-cursor"
        ? ok(route, { reports: [olderReport], nextCursor: null })
        : ok(route, {
            reports: Array.from({ length: 100 }, (_, index) => ({
              ...olderReport,
              id: 200 - index,
            })),
            nextCursor: "older-cursor",
          });
    });
    await page.route("**/api/v1/reports/100", (route) => ok(route, { report: olderReport }));
    await page.route("**/api/v1/reports/100/evidence", (route) =>
      ok(route, {
        evidence: {
          reportId: olderReport.id,
          evidenceRecorded: false,
          receivedAt: olderReport.receivedAt,
          detectedFormat: olderReport.reportType,
          schemaGeneration: "rfc9990",
          rawSize: null,
          sha256: null,
          reason: "predates-evidence-capture",
          warnings: null,
          authenticity: null,
        },
      }),
    );
    let expired = false;
    await page.route(/\/api\/v1\/reports\/100\/records(?:\?|$)/u, (route) => {
      const second = new URL(route.request().url()).searchParams.get("offset") === "25";
      return ok(
        route,
        expired
          ? { availability: "retention-expired", rows: [], nextOffset: null }
          : {
              availability: "available",
              rows: [
                {
                  rowId: second ? 2 : 1,
                  sourceIp: second ? "192.0.2.12" : "192.0.2.11",
                  count: 7,
                  disposition: "none",
                  dkimEvaluated: "pass",
                  spfEvaluated: "fail",
                  headerFrom: phoneDomain,
                },
              ],
              nextOffset: second ? null : 25,
            },
      );
    });

    const coverage = page.getByLabel("Report archive index coverage");
    await open(page, `/reports?policyDomain=${phoneDomain}`, coverage);
    await page.getByText("Browse reports by receipt time", { exact: true }).click();
    await browserExpect(
      page.getByRole("button", { name: "View report 200", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Next archive page", exact: true }).click();
    const view = page.getByRole("button", { name: "View report 100", exact: true });
    const detail = page.locator("#report-evidence-detail");
    await view.click();
    await browserExpect(detail.getByText("192.0.2.11", { exact: true })).toBeVisible();
    await detail.getByRole("button", { name: "Next records page", exact: true }).click();
    await browserExpect(detail.getByText("192.0.2.12", { exact: true })).toBeVisible();
    await browserExpect(detail.getByText("192.0.2.11", { exact: true })).toHaveCount(0);
    await expectNoPageScroll(page);
    await detail.getByRole("button", { name: "Close receipt evidence", exact: true }).click();
    expired = true;
    await view.click();
    await browserExpect(
      detail.getByText("Retention expired for this report's parsed records."),
    ).toBeVisible();
    await browserExpect(detail.getByText("192.0.2.12", { exact: true })).toHaveCount(0);
  });
});

it("defers Reports chart requests until Alignment & volume is opened", async () => {
  const path = `/reports?policyDomain=${phoneDomain}`;
  await withPage(1440, async (page) => {
    const chartRequests = await observeReportCharts(page);
    const reportsTab = page.getByRole("tab", { name: "Ingested reports" });
    const alignmentTab = page.getByRole("tab", { name: "Alignment & volume" });
    await open(page, path, page.getByRole("rowheader", { name: new RegExp(phoneReporter) }));
    await browserExpect(reportsTab).toHaveAttribute("aria-selected", "true");
    const explanation = page.getByText("What alignment means for this domain", { exact: true });
    await browserExpect(explanation).toBeAttached();
    await browserExpect(explanation).toBeHidden();
    // Measure cold requests after the populated Reports view has gone quiet, before clicking.
    await page.waitForLoadState("networkidle");
    expect(chartRequests, "The default Reports tab must not request chart assets").toEqual([]);
    await browserExpect(page.getByLabel("Report charts", { exact: true })).toHaveCount(0);

    await alignmentTab.click();
    await expectDrawnReportCharts(page);
    expect(chartRequests.length).toBeGreaterThan(0);

    const legend = page.getByRole("button", { name: "Both aligned", exact: true });
    await legend.click();
    await browserExpect(legend).toHaveAttribute("aria-pressed", "false");
    await reportsTab.click();
    await browserExpect(explanation).toBeHidden();
    await alignmentTab.click();
    await expectDrawnReportCharts(page);
    await browserExpect(legend).toHaveAttribute("aria-pressed", "false");
  });

  await withPage(1440, async (page) => {
    const chartRequests = await observeReportCharts(page);
    await open(
      page,
      `${path}&tab=alignment`,
      page.getByText("What alignment means for this domain", { exact: true }),
    );
    await expectDrawnReportCharts(page);
    expect(chartRequests.length).toBeGreaterThan(0);
  });
}, 30_000);

async function observeReportCharts(page) {
  const chartRequests = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (/\/assets\/(?:chart|echarts)-[^/]+\.js$/u.test(pathname)) chartRequests.push(pathname);
  });
  await page.route(/\/api\/v1\/report-surface\?/u, (route) =>
    route.fulfill({
      json: {
        apiVersion: "v1",
        status: "ok",
        data: {
          policyDomain: phoneDomain,
          reports: [
            {
              id: 1,
              reporterName: phoneReporter,
              reportType: "dmarc-aggregate",
              periodStart: 1,
              periodEnd: 2,
              recordCount: 2,
            },
          ],
          triageItems: [],
          failureReports: [],
          failureReportPrivacy: { retained: "", discarded: "", rawArchive: "" },
          alignment: {
            totalMessages: 12,
            compliantMessages: 8,
            failedMessages: 4,
            unknownMessages: 0,
            alignedPassRate: 66.7,
            buckets: [
              {
                key: "both",
                label: "Both aligned",
                messageCount: 8,
                percentage: 66.7,
                compliant: true,
              },
              {
                key: "neither",
                label: "Neither aligned",
                messageCount: 4,
                percentage: 33.3,
                compliant: false,
              },
            ],
            details: [],
          },
          sourceVolume: {
            rows: [
              {
                sourceIp: "192.0.2.10",
                sourceHref: null,
                totalMessages: 12,
                passMessages: 8,
                failMessages: 4,
                unknownMessages: 0,
                alignedPassRate: 66.7,
              },
            ],
            longTail: null,
          },
        },
      },
    }),
  );
  return chartRequests;
}

async function expectDrawnReportCharts(page) {
  for (const name of ["Authentication outcome chart", "Top sending sources chart"]) {
    const svg = page.getByRole("group", { name, exact: true }).locator("svg");
    await browserExpect(svg).toBeVisible();
    await browserExpect(svg.locator("path[d]").first()).toBeAttached();
  }
}

it("returns from a report's source to the same working set", async () => {
  await withPage(1440, async (page) => {
    const ip = "192.0.2.10";
    await page.route(/\/api\/v1\/report-surface\?/u, (route) =>
      route.fulfill({
        json: {
          status: "ok",
          data: {
            policyDomain: phoneDomain,
            reports: [],
            triageItems: [],
            failureReports: [],
            failureReportPrivacy: { retained: "", discarded: "", rawArchive: "" },
            sourceVolume: { rows: [], longTail: null },
            alignment: {
              totalMessages: 8,
              compliantMessages: 0,
              failedMessages: 8,
              unknownMessages: 0,
              alignedPassRate: 0,
              buckets: [],
              details: [
                { id: 1, sourceIp: ip, count: 8, bucket: "dkim-only", rawDkim: [], rawSpf: [] },
              ],
            },
          },
        },
      }),
    );
    await page.route(/\/api\/v1\/sources\/192\.0\.2\.10(?:\/observations\?|$)/u, (route) =>
      route.fulfill({
        status: 503,
        json: { status: "error", error: { message: "Evidence unavailable" } },
      }),
    );
    const tab = page.getByRole("tab", { name: "Needs triage" });
    await open(page, `/reports?policyDomain=${phoneDomain}&reportType=dmarc-aggregate`, tab);
    await tab.click();
    const workingSet = `/reports?policyDomain=${phoneDomain}&reportType=dmarc-aggregate&tab=triage`;
    await browserExpect(page).toHaveURL(`${origin}${workingSet}`);
    await page.getByRole("link", { name: ip, exact: true }).click();
    const back = page.getByRole("link", { name: "Back to reports" });
    await browserExpect(back).toHaveAttribute("href", workingSet);
    await back.click();
    await browserExpect(tab).toHaveAttribute("aria-selected", "true");
    await browserExpect(page).toHaveURL(`${origin}${workingSet}`);

    const invalid = new URLSearchParams({ returnTo: "https://other.example.invalid/reports" });
    await open(
      page,
      `/sources/${ip}?${invalid}`,
      page.getByRole("link", { name: "Back to sending sources" }),
    );
    await browserExpect(
      page.getByRole("link", { name: "Back to sending sources" }),
    ).toHaveAttribute("href", "/sources");
  });
}, 30_000);

it("keeps the TLS reporting range in the address across reload", async () => {
  await withPage(1440, async (page) => {
    const requestedRanges = [];
    await page.route(/\/api\/v1\/tls\?/u, (route) => {
      requestedRanges.push(new URL(route.request().url()).searchParams.get("rangeDays"));
      return route.fulfill({ json: { status: "ok", data: { analytics: { timeSeries: [] } } } });
    });
    const range = page.getByRole("combobox", { name: "Reporting range" });
    await open(page, `/tls?policyDomain=${phoneDomain}`, range);
    await range.selectOption("90");
    await browserExpect(range).toHaveValue("90");
    await browserExpect(page).toHaveURL(`${origin}/tls?policyDomain=${phoneDomain}&rangeDays=90`);
    await page.reload();
    await browserExpect(range).toHaveValue("90");
    expect(requestedRanges).toEqual(["30", "90", "90"]);
  });
}, 30_000);

it("opens a domain-scoped alert link and clears the history filter", async () => {
  await withPage(1440, async (page) => {
    const requestedDomains = await routeAlertHistory(page);
    const history = page.getByRole("tab", { name: "Alert history" });
    const path = `/alerts?tab=history&policyDomain=${phoneDomain}`;
    await open(page, path, history);
    await browserExpect(history).toHaveAttribute("aria-selected", "true");
    expect(requestedDomains).toEqual([phoneDomain]);
    const clear = page.getByRole("button", { name: "Clear domain filter" });
    await browserExpect(page.getByRole("tabpanel", { name: "Alert history" })).toContainText(
      phoneDomain,
    );
    await clear.click();
    await browserExpect(page).toHaveURL(`${origin}/alerts?tab=history`);
    await browserExpect(history).toHaveAttribute("aria-selected", "true");
    await browserExpect(clear).toHaveCount(0);
    expect(requestedDomains).toEqual([phoneDomain, null]);
  });
}, 30_000);

it("opens alert settings tabs and ignores invalid alert bookmark parameters", async () => {
  await withPage(1440, async (page) => {
    const requestedDomains = await routeAlertHistory(page);
    for (const [query, tab] of [
      ["?tab=rules", "Rules"],
      ["?tab=channels", "Delivery channels"],
      ["", "Rules"],
      ["?tab=unknown&policyDomain=not%20a%20domain", "Rules"],
    ]) {
      const marker = page.getByRole("tab", { name: tab });
      await open(page, `/alerts${query}`, marker);
      await browserExpect(marker).toHaveAttribute("aria-selected", "true");
    }
    expect(requestedDomains).toEqual([null, null, null, null]);
  });
}, 30_000);

it("can retry and recover each failed alerts section", async () => {
  const sections = [
    ["/api/v1/alerts/rules", "Rules", "Rule configuration"],
    ["/api/v1/alerts/channels", "Delivery channels", "Delivery channels"],
    ["/api/v1/channel-deliveries", "Delivery channels", "Webhook delivery log"],
    ["/api/v1/alerts/history", "Alert history", "Alert history"],
    ["/api/v1/alerts/digests", "Alert history", "Digest history"],
  ];
  const failures = new Set(sections.map(([path]) => path));
  await withPage(1440, async (page) => {
    await routeAlertHistory(page, failures);
    const tabs = page.getByRole("tablist", { name: "Alert settings and history" });
    await open(page, "/alerts", tabs);
    for (const [path, tab, title] of sections) {
      const selected = tabs.getByRole("tab", { name: tab, exact: true });
      await selected.click();
      const panel = page.getByRole("alert").filter({
        has: page.getByRole("heading", { name: `${title} could not load`, exact: true }),
      });
      await browserExpect(panel).toBeVisible();
      failures.delete(path);
      await Promise.all([
        page.waitForResponse(
          (response) => new URL(response.url()).pathname === path && response.ok(),
          { timeout: 2000 },
        ),
        panel.getByRole("button", { name: "Retry", exact: true }).click({ timeout: 2000 }),
      ]);
      await browserExpect(selected).toHaveAttribute("aria-selected", "true");
      await browserExpect(panel).toHaveCount(0);
    }
  });
}, 30_000);

it("recovers from a shell crash at the console entry point", async () => {
  await withPage(1440, async (page) => {
    await page.addInitScript(() => {
      const matchMedia = window.matchMedia.bind(window);
      window.matchMedia = (query) => {
        if (query === "(prefers-color-scheme: dark)") throw new Error("Synthetic shell failure");
        return matchMedia(query);
      };
    });
    const fallback = page.getByRole("alert").filter({
      has: page.getByRole("heading", { name: "Unable to open TrustHeader" }),
    });
    await open(page, "/", fallback);
    await browserExpect(fallback.getByRole("button", { name: "Reload application" })).toBeVisible();
    await browserExpect(fallback).not.toContainText("Synthetic shell failure");
  });
}, 30_000);

async function routeAlertHistory(page, failures = new Set()) {
  const requestedDomains = [];
  const responses = new Map([
    ["/api/v1/alerts/rules", { rules: [] }],
    ["/api/v1/alerts/channels", { channels: [] }],
    ["/api/v1/alerts/history", { events: [] }],
    ["/api/v1/alerts/digests", { digests: [] }],
    ["/api/v1/channel-deliveries", { channels: [], retryScheduleSeconds: [] }],
  ]);
  await page.route(/\/api\/v1\/(?:alerts\/|channel-deliveries)/u, (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/v1/alerts/history") {
      requestedDomains.push(url.searchParams.get("policyDomain"));
    }
    if (failures.has(url.pathname)) {
      return route.fulfill({ status: 503, body: "Synthetic alert read failure" });
    }
    return route.fulfill({ json: { status: "ok", data: responses.get(url.pathname) } });
  });
  return requestedDomains;
}

it("focuses the desktop skip link before navigation and lets it bypass the sidebar", async () => {
  await withPage(1440, async (page) => {
    await open(
      page,
      "/domains",
      page.getByRole("heading", { name: "Monitored domains", exact: true }),
    );
    const skipLink = page.getByRole("link", { name: "Skip to main content" });
    const sidebar = page.getByRole("complementary", { name: "Application navigation" });
    await page.keyboard.press("Tab");
    await browserExpect(skipLink).toBeFocused();
    await page.keyboard.press("Tab");
    await browserExpect(sidebar.getByRole("link", { name: "TrustHeader home" })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await browserExpect(skipLink).toBeFocused();
    await page.keyboard.press("Enter");
    await browserExpect(page.getByRole("main")).toBeFocused();
  });
}, 30_000);

it.each([390, 768, 1023])(
  "opens a modal navigation drawer at %ipx and releases it at desktop width",
  async (width) => {
    await withPage(width, async (page) => {
      const identity = "operator@example.invalid";
      await page.route("**/api/v1/viewer", (route) =>
        route.fulfill({ json: { status: "ok", data: { viewer: { identity, role: "operator" } } } }),
      );
      await open(
        page,
        "/domains",
        page.getByRole("heading", { name: "Monitored domains", exact: true }),
      );
      const trigger = page.getByRole("button", { name: "Open navigation" });
      await browserExpect(trigger).toBeVisible();
      const accessibility = await page.context().newCDPSession(page);
      const skipLink = page.locator('a[href="#main-content"]');
      // Playwright's role locator can include inert elements; check Chromium's accessibility tree.
      async function skipLinkExposed() {
        const { nodes } = await accessibility.send("Accessibility.getFullAXTree");
        return nodes.some(
          (node) =>
            !node.ignored &&
            node.role?.value === "link" &&
            node.name?.value === "Skip to main content",
        );
      }
      await browserExpect.poll(skipLinkExposed).toBe(true);
      const sidebar = page.getByRole("dialog", { name: "Application navigation" });
      const controlledId = await trigger.getAttribute("aria-controls");
      expect(controlledId).toBeTruthy();
      await trigger.focus();
      await page.keyboard.press("Enter");
      const nav = sidebar.getByRole("navigation", { name: "Primary navigation" });
      const column = page.locator(".app-column");
      await browserExpect(sidebar).toHaveAttribute("id", controlledId);
      await browserExpect(sidebar).toHaveAttribute("aria-modal", "true");
      await browserExpect(sidebar).toBeFocused();
      await browserExpect(column).toHaveJSProperty("inert", true);
      await browserExpect.poll(skipLinkExposed).toBe(false);
      await skipLink.evaluate((element) => element.focus());
      await browserExpect(sidebar).toBeFocused();
      await browserExpect(page.getByRole("button", { name: "Close navigation" })).toHaveCount(1);
      await browserExpect(nav.getByRole("button", { name: "Monitoring" })).not.toHaveCSS(
        "font-size",
        "0px",
      );
      const labels = nav.getByRole("link").locator("span");
      const widths = await labels.evaluateAll((nodes) =>
        nodes.map((node) => node.getBoundingClientRect().width),
      );
      expect(widths.length).toBeGreaterThan(0);
      expect(Math.min(...widths)).toBeGreaterThan(1);
      for (const text of [identity, "operator"]) {
        const value = sidebar.getByText(text, { exact: true });
        await browserExpect(value).toBeVisible();
        expect((await value.boundingBox())?.width).toBeGreaterThan(1);
      }
      await page.keyboard.press("Shift+Tab");
      await browserExpect(nav.getByRole("link", { name: "Pending changes" })).toBeFocused();
      await page.keyboard.press("Tab");
      await browserExpect(sidebar.getByRole("link", { name: "TrustHeader home" })).toBeFocused();
      await page.keyboard.press("Escape");
      await browserExpect(sidebar).toHaveCount(0);
      await browserExpect(trigger).toBeFocused();
      await browserExpect.poll(skipLinkExposed).toBe(true);
      await page.keyboard.press("Enter");
      const backdrop = page.locator(".sidebar-backdrop");
      await backdrop.click({ position: { x: width - 8, y: 8 } });
      await browserExpect(trigger).toBeFocused();
      await browserExpect.poll(skipLinkExposed).toBe(true);
      await page.keyboard.press("Enter");
      await browserExpect(column).toHaveJSProperty("inert", true);
      await page.setViewportSize({ width: 1024, height: 844 });
      await browserExpect(page.locator("[inert]")).toHaveCount(0);
      await browserExpect(backdrop).toHaveCount(0);
      await browserExpect(sidebar).toHaveCount(0);
      await browserExpect(
        page.getByRole("navigation", { name: "Primary navigation" }),
      ).toBeVisible();
      await browserExpect.poll(skipLinkExposed).toBe(true);
      await skipLink.evaluate((element) => element.focus());
      await browserExpect(skipLink).toBeFocused();
      await browserExpect(trigger).toBeHidden();
    });
  },
  30_000,
);

it("fits a 24 CSS pixel square inside the toast dismiss target on a tablet", async () => {
  await withPage(768, async (page) => {
    await page.setViewportSize({ width: 768, height: 600 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.route("**/api/v1/export?*", (route) =>
      route.fulfill({ contentType: "application/json", body: "[]" }),
    );
    const download = page.getByRole("button", { name: "Download export", exact: true });
    await open(page, "/data-export", download);
    await page.getByLabel("Format").selectOption("json");
    await Promise.all([page.waitForEvent("download"), download.click()]);
    const dismiss = page.getByRole("button", { name: "Dismiss notification" });
    await browserExpect(dismiss).toBeVisible();
    const fits = await dismiss.evaluate((button) => {
      const { left, top, width, height } = button.getBoundingClientRect();
      return [-12, 12].every((x) =>
        [-12, 12].every((y) =>
          button.contains(document.elementFromPoint(left + width / 2 + x, top + height / 2 + y)),
        ),
      );
    });
    expect(fits, "a 24 CSS pixel square must be clickable even at its corners").toBe(true);
  });
}, 30_000);

it("keeps the current section readable in both themes and opens search from the keyboard", async () => {
  await withPage(1440, async (page) => {
    await open(page, "/", page.getByRole("heading", { name: "Overview", exact: true }));
    const navigation = page.getByRole("complementary", { name: "Application navigation" });
    const current = navigation.getByRole("link", { name: "Overview", exact: true });
    await browserExpect(current).toHaveAttribute("aria-current", "page");
    for (const [theme, background] of [
      ["dark", "rgb(0, 46, 50)"],
      ["light", "rgb(0, 63, 64)"],
    ]) {
      await page.getByRole("combobox", { name: "Theme" }).selectOption(theme);
      await browserExpect(navigation).toHaveCSS("background-color", background, { timeout: 1500 });
      await browserExpect(current).toHaveCSS("background-color", "rgb(140, 235, 210)");
      await browserExpect(current).toHaveCSS("color", "rgb(0, 53, 50)");
      await browserExpect(current).toHaveCSS("font-family", /Space Grotesk/u);
    }
    await page.keyboard.press("Control+k");
    await browserExpect(page.getByRole("searchbox")).toBeFocused();
    await page.goBack();
    await browserExpect(current).toHaveAttribute("aria-current", "page");
    await expectNoPageScroll(page);
  });
}, 30000);

it("switches daily metrics without treating missing evidence as a zero pass rate", async () => {
  await withPage(390, async (page) => {
    const alignmentTrend = Array.from({ length: 30 }, (_, index) => ({
      day: new Date(Date.UTC(2026, 7, index + 1)).toISOString().slice(0, 10),
      evaluatedMessages: index === 1 || index === 3 ? 10 : 0,
      alignedPassRate: index === 1 ? 0 : index === 3 ? 90 : null,
    }));
    const population = { messageVolume: 20, alignedPassRate: 45, sendingSources: 1 };
    const empty = { messageVolume: 0, alignedPassRate: null, sendingSources: 0 };
    await page.route("**/api/v1/overview", (route) =>
      route.fulfill({
        json: {
          status: "ok",
          data: {
            overview: {
              ...population,
              monitoredDomains: 1,
              alignmentTrend,
              attention: [],
              recentActivity: [],
              authenticityOrigins: {
                authenticallyIncluded: population,
                operatorIncluded: empty,
                unassessed: empty,
              },
            },
          },
        },
      }),
    );
    await open(page, "/", page.getByRole("heading", { name: "Aligned pass rate, all domains" }));
    const metric = page.getByRole("button", { name: "Volume", exact: true });
    await browserExpect(metric).toHaveCount(1, { timeout: 1500 });
    await browserExpect(
      page.getByRole("img", { name: /Daily aligned pass rate. 2 of 30/u }),
    ).toBeVisible();
    await metric.focus();
    await page.keyboard.press("Enter");
    await browserExpect(metric).toHaveAttribute("aria-pressed", "true");
    await browserExpect(
      page.getByRole("img", { name: /Daily evaluated messages. 2 of 30/u }),
    ).toBeVisible();
    await page.getByText("View daily alignment data").click();
    const table = page.getByRole("table", { name: "Daily alignment data" });
    await browserExpect(table.getByRole("row", { name: "2026-08-02 10 0%" })).toBeVisible();
    await browserExpect(table.getByRole("row", { name: "2026-08-03 0 No data" })).toBeVisible();
    await page.getByRole("button", { name: "Alignment", exact: true }).click();
    await browserExpect(
      page.getByRole("heading", { name: "Aligned pass rate, all domains" }),
    ).toBeVisible();
    await expectNoPageScroll(page);
  });
}, 30000);
