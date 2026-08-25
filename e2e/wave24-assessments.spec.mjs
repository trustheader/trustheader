import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("assessment history is compact and current posture stays ahead of it", async ({ page }) => {
  const policyDomain = await firstMonitoredDomain(page);
  /** @type {string[]} */
  const apiRequests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/v1/")) {
      apiRequests.push(`${request.method()} ${url.pathname}`);
    }
  });

  await page.goto(`/assessments?policyDomain=${encodeURIComponent(policyDomain)}`);
  const screen = page.locator('[data-screen="assessments"]');
  await expect(screen).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "Run history", exact: true })).toHaveCount(0);
  await expect(
    screen.getByRole("heading", { name: "Assessment history", exact: true }),
  ).toHaveCount(1);
  await expect(screen.getByText(/identical consecutive runs/u).first()).toBeVisible();

  const posture = screen.getByRole("heading", { name: "Assessment results", exact: true });
  const history = screen.getByRole("heading", { name: "Assessment history", exact: true });
  await expect(posture).toBeVisible();
  await expect(history).toBeVisible();
  await expect
    .poll(() =>
      screen.evaluate((node) => {
        const headings = [...node.querySelectorAll("h2")];
        const postureHeading = headings.find(
          (heading) => heading.textContent === "Assessment results",
        );
        const historyHeading = headings.find(
          (heading) => heading.textContent === "Assessment history",
        );
        return (
          postureHeading !== undefined &&
          historyHeading !== undefined &&
          (postureHeading.compareDocumentPosition(historyHeading) &
            Node.DOCUMENT_POSITION_FOLLOWING) !==
            0
        );
      }),
    )
    .toBe(true);

  await page.goto("/overview");
  const overview = page.locator('[data-screen="overview"]');
  await expect(overview).toBeVisible({ timeout: 30_000 });
  await overview.getByText("How to read this overview", { exact: true }).click();
  await expect(
    overview.getByText(/stored assessment grade does not independently qualify/u),
  ).toBeVisible();

  await expect.poll(() => apiRequests.length).toBe(4);
  expect(apiRequests.filter((request) => request.startsWith("POST "))).toEqual([]);
  expect(apiRequests.toSorted()).toEqual(
    [
      "GET /api/v1/assessment-surface",
      "GET /api/v1/assessments",
      "GET /api/v1/domains",
      "GET /api/v1/overview",
    ].toSorted(),
  );
});

/** @param {import("@playwright/test").Page} page */
async function firstMonitoredDomain(page) {
  const response = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(response.ok()).toBe(true);
  const body = await response.json();
  const domain = body?.data?.domains?.[0]?.domain;
  if (typeof domain !== "string" || domain === "") {
    throw new Error("The live tenant has no monitored domain for assessment history proof.");
  }
  return domain;
}
