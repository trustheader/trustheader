import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("Inbound analysis is reachable by clicking the visible application navigation", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/", { waitUntil: "domcontentloaded" });

  const sidebar = page.getByRole("complementary", { name: "Application navigation" });
  await expect(sidebar).toBeVisible();
  const primaryNavigation = sidebar.getByRole("navigation", { name: "Primary navigation" });
  const inboundLink = primaryNavigation.getByRole("link", {
    name: "Inbound analysis",
    exact: true,
  });
  await expect(inboundLink).toBeVisible();
  await expect(inboundLink).toHaveAttribute("href", "/inbound");

  await inboundLink.click();

  await expect(page).toHaveURL((url) => url.pathname === "/inbound");
  await expect(page.locator('[data-screen="inbound-correspondents"]')).toBeVisible();
});
