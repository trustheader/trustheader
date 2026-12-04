import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

const { accessHeaders } = readHarnessEnvironment();

test.use({ extraHTTPHeaders: accessHeaders });

test("assessment history is compact and current posture stays ahead of it", async ({ page }) => {
  const policyDomain = await monitoredDomainWithRepeatedAssessment(page);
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
  await expect(screen.locator('[data-v2-findings="assessments"]')).toBeVisible();
  await expect(screen.locator('[data-v2-stat-strip="assessments"]')).toBeVisible();
  await expect(
    screen.getByRole("tablist", { name: "Filter assessment findings", exact: true }),
  ).toBeVisible();
  await expect(screen.locator(".assessment-posture-tile")).toHaveCount(0);
  await screen.getByRole("tab", { name: "Passing", exact: true }).click();
  // Named, because the panel being left stays in the document while the tabs animate.
  const passingFindings = screen.getByRole("tabpanel", { name: "Passing", exact: true });
  await expect(passingFindings).toBeVisible();
  await expect(
    passingFindings.locator('article[data-status]:not([data-status="pass"])'),
  ).toHaveCount(0);
  await screen.getByRole("tab", { name: "Could not run", exact: true }).click();
  const unavailableFindings = screen.getByRole("tabpanel", { name: "Could not run", exact: true });
  await expect(unavailableFindings).toBeVisible();
  await expect(
    unavailableFindings.locator('article[data-status]:not([data-status="skipped"])'),
  ).toHaveCount(0);
  await screen.getByRole("tab", { name: "All", exact: true }).click();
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

  await page.goto("/");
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
async function monitoredDomainWithRepeatedAssessment(page) {
  const response = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...accessHeaders },
  });
  expect(response.ok()).toBe(true);
  const body = await response.json();
  const domains = body?.data?.domains;
  if (!Array.isArray(domains)) {
    throw new Error("The monitored-domain response was invalid for assessment history proof.");
  }
  for (const candidate of domains) {
    const domain = candidate?.domain;
    if (typeof domain !== "string" || domain === "") continue;
    const historyResponse = await page.request.get(
      `/api/v1/assessments?policyDomain=${encodeURIComponent(domain)}&limit=100`,
      { headers: { accept: "application/json", ...accessHeaders } },
    );
    expect(historyResponse.ok()).toBe(true);
    const historyBody = await historyResponse.json();
    const assessments = historyBody?.data?.assessments;
    if (!Array.isArray(assessments)) continue;
    for (let index = 1; index < assessments.length; index += 1) {
      const current = assessments[index - 1];
      const previous = assessments[index];
      if (
        current?.finishedAt !== null &&
        previous?.finishedAt !== null &&
        current?.score === previous?.score &&
        current?.grade === previous?.grade &&
        current?.outcome === previous?.outcome &&
        current?.errorCode === previous?.errorCode
      ) {
        return domain;
      }
    }
  }
  throw new Error(
    "No monitored domain has identical consecutive assessment runs for history proof.",
  );
}
