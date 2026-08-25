import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";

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

  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json" },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domain = domainsBody?.data?.domains?.[0]?.domain;
  if (typeof domain !== "string" || domain === "") {
    throw new Error("A populated monitored domain is required for narrow-layout proof.");
  }
  const encodedDomain = encodeURIComponent(domain);

  await openAtNarrowWidth(page, "/domains", '[data-screen="domains"]');
  const domainRows = page.locator(".domain-list .domain-list-row");
  await expect(domainRows.first()).toBeVisible();
  expect(await domainRows.count(), "domain population must be non-empty").toBeGreaterThan(0);
  expect(await gridTrackCount(domainRows.first()), "domain row columns at 390px").toBe(1);
  expect(await overflowingElements(domainRows), "domain rows overflowing their list").toEqual([]);
  await expectPageAndHeaderContained(page);

  await openAtNarrowWidth(page, "/sources", '[data-screen="sources"]');
  const sourceRows = page.locator('[data-screen="sources"] [role="listitem"]');
  await expect.poll(() => sourceRows.count()).toBeGreaterThan(0);
  expect(await overflowingElements(sourceRows), "source rows overflowing their cards").toEqual([]);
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
  const findingCodes = page.locator(".assessment-finding code");
  await expect.poll(() => findingCodes.count()).toBeGreaterThan(0);
  expect(
    await overflowingElements(findingCodes),
    "assessment target code overflowing its card",
  ).toEqual([]);
  await expectPageAndHeaderContained(page);

  await expect.poll(() => apiRequests.length).toBe(19);
  expect(apiRequests.every((request) => request.startsWith("GET "))).toBe(true);
  expect(apiRequests.toSorted()).toEqual(
    [
      "GET /api/v1/domains",
      "GET /api/v1/domains",
      "GET /api/v1/domains",
      "GET /api/v1/source-entities",
      "GET /api/v1/source-entities",
      "GET /api/v1/domains",
      "GET /api/v1/domains",
      "GET /api/v1/source-entities",
      "GET /api/v1/source-entities",
      `GET /api/v1/report-surface?policyDomain=${encodedDomain}`,
      `GET /api/v1/report-surface?policyDomain=${encodedDomain}`,
      `GET /api/v1/reports?policyDomain=${encodedDomain}&limit=100`,
      `GET /api/v1/reports?policyDomain=${encodedDomain}&limit=100`,
      "GET /api/v1/domains",
      "GET /api/v1/domains",
      `GET /api/v1/assessment-surface?policyDomain=${encodedDomain}&rangeDays=30`,
      `GET /api/v1/assessment-surface?policyDomain=${encodedDomain}&rangeDays=30`,
      `GET /api/v1/assessments?policyDomain=${encodedDomain}&limit=100`,
      `GET /api/v1/assessments?policyDomain=${encodedDomain}&limit=100`,
    ].toSorted(),
  );
});

async function openAtNarrowWidth(page, path, readySelector) {
  await page.setViewportSize(viewport);
  const response = await page.goto(path);
  expect(response?.ok()).toBe(true);
  await page.reload();
  await expect(page.locator(readySelector)).toBeVisible({ timeout: 30_000 });
}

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
  expect(geometry.breadcrumbRight, "breadcrumb/header-actions overlap").toBeLessThanOrEqual(
    geometry.actionsLeft,
  );
  expect(geometry.actionsRight, "header actions outside viewport").toBeLessThanOrEqual(
    geometry.innerWidth,
  );
}

async function gridTrackCount(locator) {
  return locator.evaluate(
    (element) =>
      globalThis.getComputedStyle(element).gridTemplateColumns.trim().split(/\s+/u).filter(Boolean)
        .length,
  );
}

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
