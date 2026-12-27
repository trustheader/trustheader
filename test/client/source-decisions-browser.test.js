import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect as browserExpect } from "@playwright/test";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build, preview } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { focusAppearance } from "../../e2e/visual-measurements.mjs";

const seenAt = "2026-10-10T11:24:00.000Z";
const outDir = mkdtempSync(join(tmpdir(), "source-decisions-"));
let server;
let browser;
let origin;

beforeAll(async () => {
  // Bundle the console once, so that no page has to fetch and parse it unbundled.
  const config = { configFile: false, logLevel: "error", build: { outDir } };
  await build({ ...config, plugins: [tailwindcss(), react()] });
  server = await preview({ ...config, preview: { host: "127.0.0.1", port: 0 } });
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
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

it("names and counts a bulk change before it runs, and runs it from the keyboard at 390px", async () => {
  await withSources({}, async (page, api) => {
    await page.getByRole("checkbox", { name: "Select source Fictional Mail" }).press("Space");
    await page.getByRole("checkbox", { name: "Select source Fictional Network" }).press("Space");
    await page.getByRole("checkbox", { name: "Select address 192.0.2.2" }).press("Space");
    const bar = page.getByRole("group", { name: "Bulk source actions" });
    await browserExpect(bar).toContainText("2 named sources and 1 address selected");
    await expectNoSidewaysScroll(page);

    const open = bar.getByRole("button", { name: "Mark selected authorized" });
    await open.press("Enter");
    const dialog = page.getByRole("alertdialog", {
      name: "Mark 2 named sources and 1 address as Authorized?",
    });
    await browserExpect(dialog).toBeVisible();
    const changes = dialog.getByRole("listitem");
    await browserExpect(changes).toHaveCount(3);
    await browserExpect(changes.nth(0)).toContainText("Fictional Mail");
    await browserExpect(changes.nth(0)).not.toContainText("Named only by its network");
    await browserExpect(changes.nth(1)).toContainText("Fictional Network");
    await browserExpect(changes.nth(1)).toContainText("Its addresses are not authorized with it");
    await browserExpect(changes.nth(2)).toContainText("192.0.2.2");
    await browserExpect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expectNoSidewaysScroll(page);

    await page.keyboard.press("Escape");
    await browserExpect(dialog).toHaveCount(0);
    await browserExpect(open).toBeFocused();
    expect(api.writes).toEqual([]);

    await open.press("Enter");
    await page.keyboard.press("Tab");
    await browserExpect(dialog.getByRole("button", { name: "Mark 3 as Authorized" })).toBeFocused();
    await page.keyboard.press("Enter");

    const main = page.getByRole("main");
    await browserExpect(main.getByRole("status")).toHaveCount(0);
    const result = main.getByText("2 named sources and 1 address marked as Authorized.", {
      exact: true,
    });
    await browserExpect(result).toBeFocused();
    await browserExpect(
      page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]'),
    ).toHaveText("2 named sources and 1 address marked as Authorized.");
    expect(api.writes).toEqual([
      [
        "/api/v1/source-entities/decisions",
        { entityKeys: ["catalogue:mail", "asn:64500"], decision: "authorized" },
      ],
      ["/api/v1/sources/decisions", { sourceIps: ["192.0.2.2"], decision: "authorized" }],
    ]);
    await browserExpect(page.getByLabel("Decision for Fictional Mail")).toHaveValue("authorized");
    await browserExpect(bar).toContainText("Select sources or addresses");
  });
}, 30_000);

it("says which changes failed and keeps only those selected", async () => {
  await withSources({ missing: ["asn:64500"], failAddresses: true }, async (page) => {
    await page.getByRole("checkbox", { name: "Select source Fictional Mail" }).click();
    await page.getByRole("checkbox", { name: "Select source Fictional Network" }).click();
    await page.getByRole("checkbox", { name: "Select address 192.0.2.2" }).click();
    await page.getByRole("button", { name: "Mark selected unauthorized" }).click();
    await page.getByRole("button", { name: "Mark 3 as Unauthorized" }).click();

    const alert = page.getByRole("alert");
    await browserExpect(alert).toContainText("1 of 3 marked as Unauthorized.");
    await browserExpect(alert).toContainText("Not changed: Fictional Network (Source not found).");
    await browserExpect(alert).toContainText("Not confirmed");
    await browserExpect(alert).toContainText("192.0.2.2 (Internal server error)");
    await browserExpect(alert).toContainText("What did not change is still selected.");
    await browserExpect(page.getByRole("main").getByRole("status")).toHaveCount(0);
    await browserExpect(
      page.getByRole("checkbox", { name: "Select source Fictional Mail" }),
    ).not.toBeChecked();
    for (const name of ["Select source Fictional Network", "Select address 192.0.2.2"]) {
      await browserExpect(page.getByRole("checkbox", { name })).toBeChecked();
    }
    await browserExpect(page.getByLabel("Decision for Fictional Network")).toHaveValue(
      "uncategorized",
    );
  });
}, 30_000);

it("does not say that a source which left the list is still selected", async () => {
  await withSources({ missing: ["asn:64500"], removeMissing: true }, async (page) => {
    await page.getByRole("checkbox", { name: "Select source Fictional Mail" }).click();
    await page.getByRole("checkbox", { name: "Select source Fictional Network" }).click();
    await page.getByRole("button", { name: "Mark selected forwarder" }).click();
    await page.getByRole("button", { name: "Mark 2 as Forwarder" }).click();

    await browserExpect(page.getByRole("alert")).toHaveText(
      "1 of 2 marked as Forwarder. Not changed: Fictional Network (Source not found). 1 of these is no longer in the list.",
    );
    await browserExpect(page.getByRole("group", { name: "Bulk source actions" })).toContainText(
      "Select sources or addresses",
    );
  });
}, 30_000);

it("never hides the focused control behind the bulk actions", async () => {
  await withSources({}, async (page) => {
    await page.getByRole("checkbox", { name: "Select source Fictional Mail" }).press("Space");
    const bar = page.getByRole("group", { name: "Bulk source actions" });
    const last = page.getByLabel("Decision for Fictional Network");
    for (let step = 0; step < 20; step += 1) {
      await page.keyboard.press("Tab");
      const focused = await page.locator(":focus").boundingBox();
      const cover = await bar.boundingBox();
      expect(focused.y + focused.height).toBeLessThanOrEqual(cover.y);
      if (await last.evaluate((element) => element === document.activeElement)) return;
    }
    throw new Error("The last decision control was not reached.");
  });
}, 30_000);

it("keeps the onboarding queue apart from the inventory and moves a decided address out of it", async () => {
  await withSources({ path: "/sources?view=onboarding" }, async (page, api) => {
    await browserExpect(
      page.getByRole("tab", { name: "Sender onboarding (2 waiting)" }),
    ).toHaveAttribute("aria-selected", "true");
    await browserExpect(page.getByRole("table", { name: "Named sending sources" })).toHaveCount(0);
    const sender = page.getByRole("article", { name: "Sender 192.0.2.2" });
    await browserExpect(sender).toContainText("Address of Fictional Network");
    await expectNoSidewaysScroll(page);

    const liveRegion = page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]');
    await browserExpect(liveRegion).toBeEmpty();
    await sender.getByRole("button", { name: "Mark authorized" }).press("Enter");

    const main = page.getByRole("main");
    await browserExpect(main.getByRole("status")).toHaveCount(0);
    const result = main.getByText("192.0.2.2 marked as Authorized.", { exact: true });
    await browserExpect(result).toBeFocused();
    await browserExpect(liveRegion).toHaveText("192.0.2.2 marked as Authorized.");
    expect(api.writes).toEqual([
      ["/api/v1/sources/192.0.2.2/onboarding", { kind: "authorized", spfInclude: null }],
    ]);
    await browserExpect(sender).toHaveCount(0);
    await page.getByRole("button", { name: "Show resolved addresses" }).click();
    await browserExpect(sender).toContainText("Resolved: Authorized");
    await browserExpect(liveRegion).toContainText("Showing resolved addresses");
    await page.getByRole("button", { name: "Show resolved addresses" }).click();
    await browserExpect(liveRegion).toContainText("Resolved addresses hidden");

    await page.getByRole("tab", { name: "Sources" }).click();
    await browserExpect(page.getByRole("table", { name: "Named sending sources" })).toBeVisible();
    expect(new URL(page.url()).search).toBe("");
  });
}, 30_000);

it("shows the tab that the address names after a sidebar link, Back and a reload", async () => {
  await withSources({}, async (page) => {
    const inventoryTab = page.getByRole("tab", { name: "Sources" });
    const onboardingTab = page.getByRole("tab", { name: "Sender onboarding (2 waiting)" });
    const selected = page.getByRole("checkbox", { name: "Select source Fictional Mail" });
    await selected.click();
    await onboardingTab.click();
    await browserExpect(page).toHaveURL(/\/sources\?view=onboarding$/u);
    await browserExpect(onboardingTab).toBeFocused();

    await page.getByRole("button", { name: "Open navigation" }).click();
    await page
      .getByRole("navigation", { name: "Primary navigation" })
      .getByRole("link", { name: "Sources" })
      .click();
    await browserExpect(page).toHaveURL(/\/sources$/u);
    await browserExpect(inventoryTab).toHaveAttribute("aria-selected", "true");
    // A change of tab is not a new page, so the selection is still there.
    await browserExpect(selected).toBeChecked();

    await page.goBack();
    await browserExpect(onboardingTab).toHaveAttribute("aria-selected", "true");
    await page.reload();
    await browserExpect(onboardingTab).toHaveAttribute("aria-selected", "true");
  });
}, 30_000);

it("draws the line under the whole active tab, also when the waiting count changes", async () => {
  await withSources({}, async (page) => {
    await expectLineUnderActiveTab(page, "Sources");
    await page.getByRole("tab", { name: "Sender onboarding (2 waiting)" }).click();
    await expectLineUnderActiveTab(page, "Sender onboarding (2 waiting)");

    const sender = page.getByRole("article", { name: "Sender 192.0.2.2" });
    await sender.getByRole("button", { name: "Mark forwarder" }).click();
    await expectLineUnderActiveTab(page, "Sender onboarding (1 waiting)");
  });
}, 30_000);

it("draws a contrasting keyboard outline on source controls in every colour mode", async () => {
  await withSources({}, async (page) => {
    const decision = page.getByRole("combobox", { name: "Decision for Fictional Mail" });
    const addresses = page
      .locator("summary")
      .filter({ hasText: /^1 address$/u })
      .first();
    const themePicker = page.getByRole("combobox", { name: "Theme", exact: true });
    for (const mode of ["light", "dark", "forced colours"]) {
      const theme = mode === "dark" ? "dark" : "light";
      await page.emulateMedia({ forcedColors: mode === "forced colours" ? "active" : "none" });
      await themePicker.selectOption(theme);
      await browserExpect(page.locator("html")).toHaveAttribute("data-theme", theme);
      for (const control of [decision, addresses]) {
        await browserExpect(control).toBeVisible();
        await control.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await browserExpect(control).toBeFocused();
        const outline = await focusAppearance(control);
        expect(outline.visible, `Visible keyboard outline in ${mode}`).toBe(true);
        expect(outline.contrast, `Keyboard outline contrast in ${mode}`).toBeGreaterThanOrEqual(3);
      }
    }
  });
}, 30_000);

it("announces single-row source decisions without moving focus and onboarding Show more pages", async () => {
  await withSources({}, async (page) => {
    const liveRegion = page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]');
    const main = page.getByRole("main");
    await browserExpect(liveRegion).toBeEmpty();

    const firstDecision = page.getByRole("combobox", { name: "Decision for Fictional Mail" });
    await firstDecision.selectOption("authorized");
    const storedFeedback = main.getByText("Source decision stored.", { exact: true });
    await browserExpect(storedFeedback).toBeVisible();
    await browserExpect(main.getByRole("status")).toHaveCount(0);
    await browserExpect(liveRegion).toHaveText("Source decision stored.");
    await browserExpect(storedFeedback).not.toBeFocused();

    // A second single-row decision produces the same text, so the live region span must replace.
    const previousSpan = await liveRegion.locator("span").elementHandle();
    const secondDecision = page.getByRole("combobox", { name: "Decision for Fictional Network" });
    await secondDecision.selectOption("forwarder");
    await browserExpect(liveRegion).toHaveText("Source decision stored.");
    await browserExpect
      .poll(async () =>
        liveRegion.locator("span").evaluate((node, old) => node !== old, previousSpan),
      )
      .toBe(true);
    await previousSpan?.dispose();
  });

  const manySenders = Array.from({ length: 27 }, (_, index) =>
    waitingSender(`192.0.2.${String(index + 1)}`),
  );
  await withSources(
    { path: "/sources?view=onboarding", onboardingQueue: manySenders },
    async (page) => {
      const liveRegion = page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]');
      await browserExpect(liveRegion).toBeEmpty();
      await page.getByRole("button", { name: "Show more (2 left)", exact: true }).click();
      await browserExpect(page.getByRole("article", { name: "Sender 192.0.2.27" })).toBeVisible();
      await browserExpect(liveRegion).toHaveText("Showing 27 of 27 addresses.");
    },
  );
}, 30_000);

it("keeps the inventory usable when the onboarding queue cannot be read", async () => {
  await withSources({ failQueue: true }, async (page) => {
    await browserExpect(page.getByLabel("Decision for Fictional Mail")).toBeEnabled();
    await page.getByRole("tab", { name: "Sender onboarding" }).click();
    await browserExpect(page.getByRole("alert")).toContainText("Internal server error");
  });
}, 30_000);

/** A small stateful API, so the page is checked against what was stored. */
async function withSources(options, body) {
  const {
    path = "/sources",
    missing = [],
    removeMissing = false,
    failAddresses = false,
    failQueue = false,
    onboardingQueue = null,
  } = options;
  const api = { writes: [] };
  const entities = [
    entity("catalogue:mail", "Fictional Mail", false, "192.0.2.1"),
    entity("asn:64500", "Fictional Network", true, "192.0.2.2"),
  ];
  const queue = onboardingQueue ?? entities.map(({ addresses: [{ ip }] }) => waitingSender(ip));
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(8_000);
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const send = (data) => route.fulfill({ json: { apiVersion: "v1", status: "ok", data } });
    const fail = () =>
      route.fulfill({
        status: 500,
        json: { status: "error", error: { message: "Internal server error" } },
      });
    if (request.method() === "GET") {
      if (pathname === "/api/v1/source-entities") return send({ entities, truncated: false });
      if (pathname === "/api/v1/sources/onboarding") {
        return failQueue ? fail() : send({ onboarding: queue });
      }
      return fail();
    }
    const input = request.postDataJSON();
    api.writes.push([pathname, input]);
    if (pathname === "/api/v1/source-entities/decisions") {
      const applied = entities.filter(
        ({ key }) => input.entityKeys.includes(key) && !missing.includes(key),
      );
      for (const item of applied) item.decision = input.decision;
      if (removeMissing) {
        entities.splice(
          0,
          entities.length,
          ...entities.filter(({ key }) => !missing.includes(key)),
        );
      }
      return send({
        applied: applied.map(({ key }) => ({ entityKey: key, decision: input.decision })),
        rejected: missing.map((entityKey) => ({ entityKey, reason: "Source not found." })),
      });
    }
    if (pathname.startsWith("/api/v1/source-entities/") && request.method() === "PATCH") {
      const entityKey = decodeURIComponent(pathname.split("/").at(-1));
      const matched = entities.find(({ key }) => key === entityKey);
      if (matched !== undefined) matched.decision = input.decision;
      return send({ entity: matched ?? {} });
    }
    if (failAddresses) return fail();
    const ips = input.sourceIps ?? [decodeURIComponent(pathname.split("/").at(-2))];
    for (const entry of queue.filter(({ sourceIp }) => ips.includes(sourceIp))) {
      entry.state = "resolved";
      entry.resolution = input.decision ?? input.kind;
      entry.decision = entry.resolution;
    }
    return send(
      input.sourceIps === undefined
        ? { source: {} }
        : { applied: ips.map((sourceIp) => ({ sourceIp })), rejected: [] },
    );
  });
  try {
    await page.goto(`${origin}${path}`);
    await browserExpect(page.locator('[data-screen="sources"]')).toBeVisible({ timeout: 12_000 });
    await body(page, api);
  } finally {
    await page.close();
  }
}

/** The line slides to a new tab, so this waits for it to finish before it compares the boxes. */
async function expectLineUnderActiveTab(page, name) {
  const tab = page.getByRole("tab", { name, exact: true, selected: true });
  await browserExpect(tab).toBeVisible();
  const line = page.locator('[data-slot="tabs-indicator"]');
  await line.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => null))),
  );
  await browserExpect
    .poll(async () => {
      const [tabBox, lineBox] = [await tab.boundingBox(), await line.boundingBox()];
      return Math.max(
        Math.abs(tabBox.x - lineBox.x),
        Math.abs(tabBox.width - lineBox.width),
        Math.abs(tabBox.y + tabBox.height - lineBox.y - lineBox.height),
      );
    })
    .toBeLessThanOrEqual(1);
}

async function expectNoSidewaysScroll(page) {
  const overflow = await page.evaluate(() => {
    const root = document.documentElement;
    return Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth;
  });
  expect(overflow).toBeLessThanOrEqual(0);
}

function entity(key, name, weak, ip) {
  return {
    key,
    name,
    attribution: weak ? "asn-weak" : "catalogue",
    weak,
    decision: "uncategorized",
    proposedDecision: null,
    decisionConflict: null,
    messageCount: 12,
    compliancePercent: 50,
    showAddressesByDefault: true,
    addresses: [
      {
        ip,
        ptr: null,
        asn: null,
        networkOperator: null,
        messageCount: 12,
        passingMessages: 6,
        lastSeen: seenAt,
      },
    ],
  };
}

function waitingSender(sourceIp) {
  return {
    sourceIp,
    state: "detected",
    decision: "uncategorized",
    firstSeen: seenAt,
    lastSeen: seenAt,
    messageCount: 12,
    authentication: { dkim: "pass", spf: "fail" },
    enrichment: { platformKey: null, platformName: null, ptr: null, networkOperator: null },
    queueAgeDays: 1,
    stateChangedAt: seenAt,
    policyDomains: [
      {
        domain: "example.invalid",
        messageCount: 12,
        periodsObserved: 1,
        authentication: "fail",
      },
    ],
  };
}
