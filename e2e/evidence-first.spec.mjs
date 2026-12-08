import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders, viewport: { width: 390, height: 844 } });

test.beforeEach(async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    if (route.request().method() === "GET") await route.continue();
    else await route.abort();
  });
});

test("inbound retained counts lead the closed evidence note", async ({ page }) => {
  const response = page.waitForResponse(
    (item) => new URL(item.url()).pathname === "/api/v1/inbound/correspondents",
  );
  await page.goto("/inbound", { waitUntil: "domcontentloaded" });
  const result = await response;
  expect(result.status()).toBe(200);
  const body = await result.json();
  const count = body.data?.correspondents?.length;
  expect(Number.isSafeInteger(count)).toBe(true);
  const screen = page.locator('[data-screen="inbound-correspondents"]');
  const summary = screen.locator("[data-inbound-summary]");
  if (count > 0) await expect(summary).toBeVisible();
  else
    await expect(
      screen.getByRole("heading", { name: /No (inbound|retained) correspondence/u }),
    ).toBeVisible();

  const notes = screen.locator("details[data-inbound-evidence-notes]");
  await expect(notes).toBeVisible();
  await expect(notes).not.toHaveAttribute("open", "");
  await expect(summary.locator("dd")).toHaveCount(4);
  await expect(summary.locator("dd").first()).toHaveText(String(count));
  expect(
    await summary.evaluate((node) => node.getBoundingClientRect().bottom <= window.innerHeight),
  ).toBe(true);
  await notes.locator("summary").click();
  await expect(screen.getByRole("region", { name: "Inbound evidence coverage" })).toBeVisible();
});

test("compliance evidence renders one matrix row per monitored domain", async ({ page }) => {
  const response = page.waitForResponse(
    (item) => new URL(item.url()).pathname === "/api/v1/compliance-evidence",
  );
  await page.goto("/compliance", { waitUntil: "domcontentloaded" });
  const result = await response;
  expect(result.status()).toBe(200);
  const body = await result.json();
  const count = body.data?.mappings?.[0]?.domains?.length;
  expect(count, "proof needs a populated evidence pack").toBeGreaterThan(0);
  const screen = page.locator('[data-screen="compliance-evidence"]');
  await expect(
    screen.getByRole("table", { name: "Named control mappings and current evidence" }),
  ).toBeVisible();
  const matrix = screen.locator("[data-compliance-domain-matrix]");
  await expect(matrix).toBeVisible();
  await expect(matrix.locator('tbody th[scope="row"]')).toHaveCount(count);
  expect(await matrix.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
});
