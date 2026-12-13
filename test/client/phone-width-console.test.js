import { chromium, expect as browserExpect } from "@playwright/test";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { createServer } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  phoneDomain,
  phoneReporter,
  phoneSource,
  routePhoneConsole,
} from "../support/phone-console-fixture.js";

let preview;
let browser;
let origin;

beforeAll(async () => {
  // Use the same HTML, lazy routes, CSS and library components as the console.
  preview = await createServer({
    configFile: false,
    plugins: [tailwindcss(), react()],
    server: { host: "127.0.0.1", port: 0, hmr: false },
  });
  await preview.listen();
  const address = preview.httpServer?.address();
  if (!address || typeof address === "string" || address.address !== "127.0.0.1") {
    throw new Error("Expected loopback preview");
  }
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch();
}, 30_000);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    await preview?.close();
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
      for (const [path, table, columnCount] of [
        ["/domains", domains, 5],
        [`/reports?policyDomain=${phoneDomain}`, reports, 5],
        ["/sources", sources, 7],
      ]) {
        const rows = table.locator("tbody tr");
        await open(page, path, rows.first());
        await browserExpect(table.getByRole("columnheader")).toHaveCount(columnCount);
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
