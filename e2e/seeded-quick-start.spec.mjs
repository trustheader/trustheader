import { expect, test } from "@playwright/test";

import { navigateToAppReadyState } from "./app-ready.mjs";

test("the documented default seed makes the authenticated overview non-empty", async ({ page }) => {
  const response = await navigateToAppReadyState(page);

  expect(response).not.toBeNull();
  expect(response?.ok()).toBe(true);

  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await expect(
    page.getByRole("heading", {
      name: "Start by adding a monitored domain",
    }),
  ).toHaveCount(0);

  const statistics = page.getByLabel("Overview statistics", { exact: true });
  /** @type {[string, string][]} */
  const expected = [
    ["Domains monitored", "5"],
    ["Messages observed (30d)", "298"],
    ["Aligned pass rate (30d)", "42.28%"],
    ["Sending sources (30d)", "4"],
  ];
  for (const [label, value] of expected) {
    await expect(statistics.getByText(label, { exact: true }).locator("..")).toHaveText(
      `${label}${value}`,
    );
  }

  await expect(page.getByRole("link", { name: "example.invalid", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: /assessment finished/u }).first()).toBeVisible();
});
