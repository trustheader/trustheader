import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { monitoredDomainWithEvidence } from "./populated-domain.mjs";

const { accessHeaders } = readHarnessEnvironment();
const viewport = { width: 390, height: 844 };

test.use({ extraHTTPHeaders: accessHeaders });

test("affected operator surfaces remain measurable and contained at 390px after reload", async ({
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

  const domain = await monitoredDomainWithEvidence(page, {
    minimumReports: 1,
    minimumAssessments: 1,
  });
  apiRequests.length = 0;
  const encodedDomain = encodeURIComponent(domain);

  await openAtNarrowWidth(page, "/domains", '[data-screen="domains"]');
  const domainTable = page.locator(
    '[data-v2-list="domains"] [aria-label="Monitored domains table"]',
  );
  await expect(domainTable).toBeVisible();
  const domainRows = domainTable.locator("tbody tr");
  await expect(domainRows.first()).toBeVisible();
  expect(await domainRows.count(), "domain population must be non-empty").toBeGreaterThan(0);
  const domainGeometry = await domainTable.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const root = document.documentElement;
    return {
      left: box.left,
      right: box.right,
      width: box.width,
      pageOverflow: Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth,
    };
  });
  expect(domainGeometry.width, "domain table region width at 390px").toBeGreaterThan(0);
  expect(domainGeometry.left, "domain table region starts inside viewport").toBeGreaterThanOrEqual(
    -1,
  );
  expect(domainGeometry.right, "domain table region ends inside viewport").toBeLessThanOrEqual(
    viewport.width + 1,
  );
  expect(
    domainGeometry.pageOverflow,
    "domain table does not overflow the page",
  ).toBeLessThanOrEqual(0);
  await expectPageAndHeaderContained(page);

  await openAtNarrowWidth(page, "/sources", '[data-screen="sources"]');
  const sourceRows = page.locator('[data-screen="sources"] [data-v2-list="sources"] tbody tr');
  await expect.poll(() => sourceRows.count()).toBeGreaterThan(0);
  expect(await overflowingElements(sourceRows), "source rows overflowing their table").toEqual([]);
  await expectPageAndHeaderContained(page);

  await openAtNarrowWidth(
    page,
    `/reports?policyDomain=${encodedDomain}`,
    '[data-screen="reports"]',
  );
  await expectPageAndHeaderContained(page);

  await openAtNarrowWidth(
    page,
    `/assessments?policyDomain=${encodedDomain}`,
    '[data-screen="assessments"]',
  );
  const findingCodes = page.locator(
    '[data-screen="assessments"] [data-v2-findings="assessments"] article[data-status] code',
  );
  await expect.poll(() => findingCodes.count()).toBeGreaterThan(0);
  expect(
    await overflowingElements(findingCodes),
    "assessment target code overflowing its card",
  ).toEqual([]);
  await expectPageAndHeaderContained(page);

  await expect.poll(() => apiRequests.length).toBe(9);
  expect(apiRequests.every((request) => request.startsWith("GET "))).toBe(true);
  expect(apiRequests.toSorted()).toEqual(
    [
      "GET /api/v1/domains",
      "GET /api/v1/source-entities",
      "GET /api/v1/domains",
      "GET /api/v1/source-entities",
      `GET /api/v1/report-surface?policyDomain=${encodedDomain}`,
      `GET /api/v1/reports?policyDomain=${encodedDomain}&limit=100`,
      "GET /api/v1/domains",
      `GET /api/v1/assessment-surface?policyDomain=${encodedDomain}&rangeDays=30`,
      `GET /api/v1/assessments?policyDomain=${encodedDomain}&limit=100`,
    ].toSorted(),
  );
});

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} path
 * @param {string} readySelector
 */
async function openAtNarrowWidth(page, path, readySelector) {
  await page.setViewportSize(viewport);
  const response = await page.goto(path);
  expect(response?.ok()).toBe(true);
  await page.reload();
  await expect(page.locator(readySelector)).toBeVisible({ timeout: 30_000 });
}

/** @param {import('@playwright/test').Page} page */
async function expectPageAndHeaderContained(page) {
  const geometry = await page.evaluate(() => {
    const root = globalThis.document.documentElement;
    const breadcrumb = globalThis.document.querySelector(".breadcrumb")?.getBoundingClientRect();
    const actions = globalThis.document.querySelector(".header-actions")?.getBoundingClientRect();
    return {
      scrollWidth: root.scrollWidth,
      innerWidth: globalThis.innerWidth,
      breadcrumbRight: breadcrumb?.right ?? null,
      actionsLeft: actions?.left ?? null,
      actionsRight: actions?.right ?? null,
    };
  });
  expect(geometry.scrollWidth, "page scrollWidth").toBeLessThanOrEqual(geometry.innerWidth);
  expect(geometry.breadcrumbRight).not.toBeNull();
  expect(geometry.actionsLeft).not.toBeNull();
  expect(geometry.actionsRight).not.toBeNull();
  if (
    geometry.breadcrumbRight === null ||
    geometry.actionsLeft === null ||
    geometry.actionsRight === null
  ) {
    throw new Error("The narrow header geometry is incomplete.");
  }
  expect(geometry.breadcrumbRight, "breadcrumb/header-actions overlap").toBeLessThanOrEqual(
    geometry.actionsLeft,
  );
  expect(geometry.actionsRight, "header actions outside viewport").toBeLessThanOrEqual(
    geometry.innerWidth,
  );
}

/** @param {import('@playwright/test').Locator} locator */
async function overflowingElements(locator) {
  return locator.evaluateAll((elements) =>
    elements.flatMap((element, index) => {
      const box = element.getBoundingClientRect();
      const parentBox = element.parentElement?.getBoundingClientRect();
      const overflowsSelf = element.scrollWidth > element.clientWidth + 1;
      const exceedsParent =
        parentBox !== undefined &&
        (box.left < parentBox.left - 1 || box.right > parentBox.right + 1);
      return overflowsSelf || exceedsParent ? [index] : [];
    }),
  );
}
