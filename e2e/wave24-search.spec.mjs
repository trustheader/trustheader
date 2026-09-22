import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("an operator searches populated monitored data then sees an explicit empty state", async ({
  context,
  page,
}) => {
  /** @type {string[]} */
  const apiRequests = [];
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/v1/")) {
      apiRequests.push(`${request.method()} ${url.pathname}${url.search}`);
    }
  });

  await page.goto("/not-found");
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json" },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domain = domainsBody?.data?.domains?.[0]?.domain;
  if (typeof domain !== "string" || domain === "") {
    throw new Error("A monitored domain is required for populated global-search proof.");
  }

  const searchLink = page.getByRole("link", { name: "Search", exact: true });
  await searchLink.focus();
  await expect(searchLink).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/search$/u);

  const form = page.getByRole("form", { name: "Search monitored data" });
  await form.locator('input[name="q"]').fill(domain);
  await form.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page).toHaveURL(
    new RegExp(`/search\\?q=${escapeRegExp(encodeURIComponent(domain))}$`, "u"),
  );
  const domainGroup = page.getByRole("region", { name: "Monitored domains", exact: true });
  await expect(domainGroup).toBeVisible({ timeout: 30_000 });
  await expect(domainGroup.getByRole("link", { name: domain, exact: true })).toHaveAttribute(
    "href",
    `/domains/${encodeURIComponent(domain)}`,
  );

  const absent = `wave24-no-match-${Date.now()}`;
  await form.locator('input[name="q"]').fill(absent);
  await form.getByRole("button", { name: "Search", exact: true }).click();
  const empty = page.getByRole("region", { name: "No search results", exact: true });
  await expect(empty.getByRole("heading", { name: `No results for “${absent}”` })).toBeVisible({
    timeout: 30_000,
  });
  await expect(empty).toContainText("monitored domains");
  await expect(empty).toContainText("source addresses");
  await expect(empty).toContainText("DKIM selectors");
  await expect(empty).toContainText("reporters");
  await expect(empty).toContainText("report IDs");

  await expect.poll(() => apiRequests.length).toBe(2);
  expect(apiRequests.every((entry) => entry.startsWith("GET "))).toBe(true);
  expect(apiRequests).toEqual([
    `GET /api/v1/search?q=${encodeURIComponent(domain)}`,
    `GET /api/v1/search?q=${encodeURIComponent(absent)}`,
  ]);
});

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
