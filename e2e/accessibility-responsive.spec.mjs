import { expect, test } from "@playwright/test";

import { installAccessHeaders, navigateToAppReadyState } from "./app-ready.mjs";
import { readHarnessEnvironment } from "./harness-environment.mjs";

const narrowViewport = { width: 390, height: 844 };
const routeReadyTimeout = 15_000;

test.describe("authenticated product surfaces on a narrow viewport", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(narrowViewport);
  });

  test("keeps each completed screen visible without horizontal page overflow", async ({ page }) => {
    const policyDomain = await firstMonitoredDomain(page);
    const surfaces = [
      { path: "/", screen: "overview", heading: "Overview" },
      { path: "/domains", screen: "domains", heading: "Monitored domains", level: 1 },
      {
        path: `/reports?policyDomain=${encodeURIComponent(policyDomain)}`,
        screen: "reports",
        heading: "Reports",
      },
      {
        path: `/assessments?policyDomain=${encodeURIComponent(policyDomain)}`,
        screen: "assessments",
        heading: policyDomain,
      },
      {
        path: "/sources",
        screen: "sources",
        heading: "Sending sources",
      },
      {
        path: `/tls?policyDomain=${encodeURIComponent(policyDomain)}`,
        screen: "tls",
        heading: /^(Reported TLS delivery|No TLS delivery reports were received in this range)$/u,
      },
      {
        path: "/alerts",
        screen: "alerts",
        heading: "Alerts & notifications",
      },
      {
        path: "/rollout",
        screen: "rollout",
        heading: "Rollout & enforcement",
      },
      {
        path: "/diagnostics",
        screen: "diagnostics",
        heading: "Diagnostics",
      },
    ];

    for (const surface of surfaces) {
      const response = await navigateToAppReadyState(page, surface.path);
      expect(response).not.toBeNull();
      expect(response?.ok()).toBe(true);

      const screen = page.locator(`[data-screen="${surface.screen}"]`);
      await expect(screen).toBeVisible({ timeout: routeReadyTimeout });
      await expect(
        screen.getByRole("heading", {
          name: surface.heading,
          exact: true,
          ...(surface.level === undefined ? {} : { level: surface.level }),
        }),
      ).toBeVisible({ timeout: routeReadyTimeout });
      await expectNoHorizontalPageOverflow(page, surface.screen);
    }
  });

  test("keeps source inventory scale visible for named entities and standalone drilldowns", async ({
    page,
  }) => {
    await navigateToAppReadyState(page, "/sources");
    const inventory = page.locator('[data-screen="sources"]');
    const sourceRows = inventory.locator("tbody tr");
    const sourceLinks = inventory.locator('a[href^="/sources/"]');

    await expect(sourceRows.first()).toBeVisible({ timeout: routeReadyTimeout });
    expect(await sourceRows.count(), "named source population must be non-empty").toBeGreaterThan(
      0,
    );
    await expect(sourceLinks.first()).toBeVisible();
    expect(
      await sourceLinks.count(),
      "address drilldown population must be non-empty",
    ).toBeGreaterThan(0);

    const firstSource = sourceLinks.first();
    const standaloneHref = await firstSource.getAttribute("href");
    expect(standaloneHref).toMatch(/^\/sources\/[^/]+$/u);

    const allowsModifiedClick = await firstSource.evaluate((element) => {
      let applicationPreventedDefault = true;
      /** @param {MouseEvent} event */
      const suppressNavigation = (event) => {
        applicationPreventedDefault = event.defaultPrevented;
        event.preventDefault();
      };
      globalThis.document.addEventListener("click", suppressNavigation, {
        once: true,
      });
      const event = new globalThis.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
      });
      element.dispatchEvent(event);
      return !applicationPreventedDefault;
    });
    expect(allowsModifiedClick).toBe(true);

    await firstSource.click();
    await expect(page).toHaveURL((url) => url.pathname === standaloneHref);
    await expect(page.locator('[data-embedded-source="false"]')).toBeVisible();
    await expectNoHorizontalPageOverflow(page, "source-detail");

    if (standaloneHref === null) {
      throw new Error("The source inventory did not provide a standalone link.");
    }
    await expect(page.getByRole("link", { name: "Back to sending sources" })).toBeVisible();
  });

  test("keeps visible keyboard focus through responsive navigation and alert controls", async ({
    page,
  }) => {
    await navigateToAppReadyState(page);
    const navigationTrigger = page.getByRole("button", {
      name: "Open navigation",
    });
    await navigationTrigger.focus();
    await page.keyboard.press("Enter");

    const navigation = page.getByRole("navigation", {
      name: "Primary navigation",
    });
    await expect(navigation).toBeVisible();
    await expect(page.getByRole("link", { name: "Overview" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(navigationTrigger).toBeFocused();
    await expectVisibleFocus(navigationTrigger);

    await navigateToAppReadyState(page, "/alerts");
    const rulesTab = page.getByRole("tab", { name: "Rules" });
    await rulesTab.focus();
    await page.keyboard.press("ArrowRight");

    const channelsTab = page.getByRole("tab", { name: "Delivery channels" });
    await expect(channelsTab).toBeFocused();
    await expect(channelsTab).toHaveAttribute("aria-selected", "true");
    await expectVisibleFocus(channelsTab);
    await expect(
      page.getByRole("heading", { name: "Delivery channels", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("form", { name: "Add a delivery channel", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Channel ID")).toBeVisible();
    await expect(page.getByLabel("Kind")).toBeVisible();
    await expect(page.getByLabel("Target")).toBeVisible();

    await page.keyboard.press("ArrowRight");
    const historyTab = page.getByRole("tab", { name: "Alert history" });
    await expect(historyTab).toBeFocused();
    await expect(historyTab).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("heading", { name: "Alert history" })).toBeVisible();
    await expectNoHorizontalPageOverflow(page, "alerts-history");
  });

  test("recovers settings reads in place after a repeated failure", async ({ page }) => {
    const policyDomain = await firstMonitoredDomain(page);
    const surfaces = [
      {
        path: "/roles",
        endpoint: "/api/v1/roles",
        retryName: "Try again to load access roles",
        loadingName: "Loading access roles",
        ready: page.getByRole("region", { name: "Access and roles" }),
      },
      {
        path: "/registration",
        endpoint: "/api/v1/registration",
        retryName: "Try again to load registration data",
        loadingName: "Loading registration state",
        ready: page.getByRole("region", { name: "Registrations" }),
      },
      {
        path: "/retention",
        endpoint: "/api/v1/retention",
        retryName: "Try again to load retention data",
        loadingName: "Loading retention policy",
        ready: page.locator('[data-screen="retention"]'),
      },
      {
        path: "/usage",
        endpoint: "/api/v1/usage",
        retryName: "Try again to load storage and usage data",
        loadingName: "Loading storage and usage",
        ready: page.locator('[data-screen="usage"]'),
      },
      {
        path: "/inbound",
        endpoint: "/api/v1/inbound/correspondents",
        retryName: "Try again to load inbound correspondents",
        loadingName: "Loading inbound correspondents",
        ready: page.locator('[data-screen="inbound-correspondents"]'),
      },
      {
        path: "/inbound/setup",
        endpoint: "/api/v1/inbound/setup",
        retryName: "Try again to load inbound setup",
        loadingName: "Loading inbound setup",
        ready: page.locator('[data-screen="inbound-setup"]'),
      },
      {
        path: `/domains/${encodeURIComponent(policyDomain)}`,
        endpoint: `/api/v1/domains/${encodeURIComponent(policyDomain)}`,
        retryName: "Try again",
        retryWithin: page
          .getByRole("heading", { name: "The monitored domain could not load" })
          .locator(".."),
        loading: page.getByText("Loading domain…", { exact: true }),
        ready: page.getByRole("heading", { name: policyDomain, exact: true }),
      },
      {
        path: `/domains/${encodeURIComponent(policyDomain)}/exit`,
        endpoint: `/api/v1/domains/${encodeURIComponent(policyDomain)}/exit`,
        retryName: "Retry loading the delegation exit bundle",
        loadingName: "Loading the delegation exit bundle",
        ready: page.getByRole("heading", { name: "Exit and portability" }),
        successBody: delegationExitSuccessBody(policyDomain),
      },
      {
        path: "/relay",
        endpoint: "/api/v1/relay",
        retryName: "Try again to load relay credentials",
        loadingName: "Loading relay credentials",
        ready: page
          .getByRole("heading", { name: "No relay credentials" })
          .or(page.getByRole("region", { name: "Relay credentials" })),
      },
      {
        path: "/pending-changes",
        endpoint: "/api/v1/pending-changes",
        retryName: "Try again to load pending changes",
        loadingName: "Loading pending changes",
        ready: page
          .getByRole("heading", { name: "No pending changes" })
          .or(page.locator("[data-pending-change]").first()),
      },
    ];

    await navigateToAppReadyState(page);
    for (const surface of surfaces) {
      let readCount = 0;
      const firstRetryResponse = createResponseGate();
      const secondRetryResponse = createResponseGate();
      const responseGates = [firstRetryResponse, secondRetryResponse];
      /** @type {string[]} */
      const methods = [];
      /** @type {number[]} */
      const injectedStatuses = [];
      await page.route(`**${surface.endpoint}`, async (route) => {
        methods.push(route.request().method());
        readCount += 1;
        const responseGate = responseGates[readCount - 2];
        if (responseGate !== undefined) await responseGate.hold();
        if (readCount <= 2) {
          injectedStatuses.push(503);
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ status: "error", error: { message: "Temporary failure." } }),
          });
          return;
        }
        if ("successBody" in surface) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(surface.successBody),
          });
          return;
        }
        await route.fallback();
      });

      await page.goto(surface.path, { waitUntil: "domcontentloaded" });
      const retry = (surface.retryWithin ?? page).getByRole("button", {
        name: surface.retryName,
      });
      await expect(retry).toBeVisible();
      await retry.focus();
      await expectVisibleFocus(retry);
      await retry.press("Enter");
      await firstRetryResponse.entered;
      await expect(surface.loading ?? loadingStatus(page, surface.loadingName)).toBeVisible();
      firstRetryResponse.release();
      await expect(retry).toBeVisible();
      await retry.press("Enter");
      await secondRetryResponse.entered;
      await expect(surface.loading ?? loadingStatus(page, surface.loadingName)).toBeVisible();
      secondRetryResponse.release();
      await expect(surface.ready).toBeVisible({ timeout: routeReadyTimeout });
      expect(readCount).toBe(3);
      expect(methods).toEqual(["GET", "GET", "GET"]);
      expect(injectedStatuses).toEqual([503, 503]);
      await page.unroute(`**${surface.endpoint}`);
    }
  });

  test("retries scheduled-export downloads without repeating a mutation or download", async ({
    page,
  }) => {
    const schedule = {
      scheduleId: "retry-proof",
      tenantId: "tenant-synthetic",
      scope: { kind: "all-domains" },
      cadence: { unit: "day", interval: 1, atUtc: "07:00" },
      anchorAt: "2026-08-20T07:00:00.000Z",
      enabled: true,
      lastCompletedPeriodEnd: null,
      emailChannelId: null,
    };
    const bootstrapSchedule = {
      ...schedule,
      scheduleId: "retry-bootstrap",
      scope: { kind: "policy-domain", policyDomain: "bootstrap.example.invalid" },
    };
    let retryPhase = false;
    let retryReads = 0;
    const firstRetryResponse = createResponseGate();
    const secondRetryResponse = createResponseGate();
    const responseGates = [firstRetryResponse, secondRetryResponse];
    /** @type {string[]} */
    const requests = [];
    await installAccessHeaders(page);
    await page.route("**/api/v1/scheduled-exports**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      requests.push(`${request.method()} ${url.pathname}${url.search}`);
      if (url.pathname === "/api/v1/scheduled-exports") {
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            apiVersion: "v1",
            status: "ok",
            data: { schedules: [bootstrapSchedule, schedule], nextCursor: null },
          }),
        });
        return;
      }
      if (url.pathname === "/api/v1/scheduled-exports/retry-bootstrap") {
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            apiVersion: "v1",
            status: "ok",
            data: {
              schedule: bootstrapSchedule,
              runs: [],
              artifacts: [],
              nextCursor: null,
            },
          }),
        });
        return;
      }
      if (url.pathname !== "/api/v1/scheduled-exports/retry-proof") return route.fallback();
      const isRetryRequest = retryPhase;
      if (isRetryRequest) retryReads += 1;
      const responseGate = isRetryRequest ? responseGates[retryReads - 1] : undefined;
      if (responseGate !== undefined) await responseGate.hold();
      if (!isRetryRequest || retryReads === 1) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ status: "error", error: { message: "Temporary failure." } }),
        });
        return;
      }
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          apiVersion: "v1",
          status: "ok",
          data: { schedule, runs: [], artifacts: [], nextCursor: null },
        }),
      });
    });

    await page.goto("/scheduled-exports", { waitUntil: "domcontentloaded" });
    const targetSchedule = page.locator("[data-schedule-row]").filter({
      has: page.getByRole("button", {
        name: "All monitored domains",
        exact: true,
      }),
    });
    await expect(targetSchedule).toBeVisible();
    await targetSchedule
      .getByRole("button", { name: "All monitored domains", exact: true })
      .click();
    const retry = page.getByRole("button", {
      name: "Try again to load downloads for all monitored domains",
    });
    await expect(retry).toBeVisible();
    retryPhase = true;
    await page.keyboard.press("Tab");
    await retry.focus();
    await expectVisibleFocus(retry);
    await retry.press("Enter");
    await firstRetryResponse.entered;
    await expect(loadingStatus(page, "Loading downloads")).toBeVisible();
    firstRetryResponse.release();
    await expect(retry).toBeVisible();
    await retry.press("Enter");
    await secondRetryResponse.entered;
    await expect(loadingStatus(page, "Loading downloads")).toBeVisible();
    secondRetryResponse.release();
    await expect(page.getByText("No completed artifacts are available yet.")).toBeVisible();
    expect(retryReads).toBe(2);
    expect(requests[0]).toBe("GET /api/v1/scheduled-exports");
    expect(
      requests.filter((request) => request === "GET /api/v1/scheduled-exports/retry-proof").length,
    ).toBeGreaterThanOrEqual(3);
    expect(requests.every((request) => request.startsWith("GET "))).toBe(true);
    expect(requests.filter((request) => request.includes("/artifacts/")).length).toBe(0);
  });

  test("retries a selected assessment run without discarding loaded posture", async ({ page }) => {
    const { policyDomain, runId } = await firstAssessmentRun(page);
    const endpoint = `/api/v1/assessments/${String(runId)}`;
    let detailReads = 0;
    const firstRetryResponse = createResponseGate();
    const secondRetryResponse = createResponseGate();
    const responseGates = [firstRetryResponse, secondRetryResponse];
    /** @type {string[]} */
    const assessmentMethods = [];

    await installAccessHeaders(page);
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/api/v1/assessments")) {
        assessmentMethods.push(request.method());
      }
    });
    await page.route(`**${endpoint}`, async (route) => {
      detailReads += 1;
      const responseGate = responseGates[detailReads - 2];
      if (responseGate !== undefined) await responseGate.hold();
      if (detailReads <= 2) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ status: "error", error: { message: "Temporary failure." } }),
        });
        return;
      }
      await route.fallback();
    });

    await page.goto(
      `/assessments?policyDomain=${encodeURIComponent(policyDomain)}&runId=${String(runId)}`,
      { waitUntil: "domcontentloaded" },
    );
    const posture = page.locator('[data-screen="assessments"]');
    await expect(posture).toBeVisible({ timeout: routeReadyTimeout });
    await expect(posture.getByRole("heading", { name: "Assessment history" })).toBeVisible();
    const retry = page.getByRole("button", {
      name: "Try again to load selected assessment run",
    });
    await expect(retry).toBeVisible();
    await retry.focus();
    await expectVisibleFocus(retry);

    await retry.press("Enter");
    await firstRetryResponse.entered;
    await expect(loadingStatus(page, "Loading the selected assessment run")).toBeVisible();
    await expect(posture.getByRole("heading", { name: "Assessment history" })).toBeVisible();
    firstRetryResponse.release();
    await expect(retry).toBeVisible();

    await retry.press("Enter");
    await secondRetryResponse.entered;
    await expect(loadingStatus(page, "Loading the selected assessment run")).toBeVisible();
    await expect(posture.getByRole("heading", { name: "Assessment history" })).toBeVisible();
    secondRetryResponse.release();
    await expect(retry).toHaveCount(0);
    await expect(posture.getByRole("heading", { name: "Assessment history" })).toBeVisible();

    expect(detailReads).toBe(3);
    expect(assessmentMethods.length).toBeGreaterThanOrEqual(4);
    expect(assessmentMethods.every((method) => method === "GET")).toBe(true);
  });

  test("retries the report archive index without discarding loaded report rows", async ({
    page,
  }) => {
    const policyDomain = await firstDomainWithReports(page);
    let indexReads = 0;
    const firstRetryResponse = createResponseGate();
    const secondRetryResponse = createResponseGate();
    const responseGates = [firstRetryResponse, secondRetryResponse];
    /** @type {string[]} */
    const methods = [];

    await installAccessHeaders(page);
    await page.route("**/api/v1/reports**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname !== "/api/v1/reports") {
        await route.fallback();
        return;
      }
      methods.push(route.request().method());
      indexReads += 1;
      const responseGate = responseGates[indexReads - 2];
      if (responseGate !== undefined) await responseGate.hold();
      if (indexReads <= 2) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ status: "error", error: { message: "Temporary failure." } }),
        });
        return;
      }
      await route.fallback();
    });

    await page.goto(`/reports?policyDomain=${encodeURIComponent(policyDomain)}`, {
      waitUntil: "domcontentloaded",
    });
    const reportRows = page.locator('[data-screen="reports"] tbody tr[data-report-row]');
    await expect(reportRows.first()).toBeVisible({ timeout: routeReadyTimeout });
    const mountedRowCount = await reportRows.count();
    expect(mountedRowCount).toBeGreaterThan(0);
    const retry = page.getByRole("button", { name: "Try again to load report archive index" });
    await expect(retry).toBeVisible();
    await retry.focus();
    await expectVisibleFocus(retry);

    await retry.press("Enter");
    await firstRetryResponse.entered;
    await expect(loadingStatus(page, "Loading report archive index")).toBeVisible();
    await expect(reportRows).toHaveCount(mountedRowCount);
    firstRetryResponse.release();
    await expect(retry).toBeVisible();

    await retry.press("Enter");
    await secondRetryResponse.entered;
    await expect(loadingStatus(page, "Loading report archive index")).toBeVisible();
    await expect(reportRows).toHaveCount(mountedRowCount);
    secondRetryResponse.release();
    await expect(page.getByLabel("Report archive index coverage")).toBeVisible();
    await expect(reportRows).toHaveCount(mountedRowCount);

    expect(indexReads).toBe(3);
    expect(methods).toEqual(["GET", "GET", "GET"]);
  });
});

/** @param {import('@playwright/test').Page} page */
async function firstMonitoredDomain(page) {
  const environment = readHarnessEnvironment();
  const response = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...environment.accessHeaders },
  });
  expect(response.ok()).toBe(true);

  /** @type {unknown} */
  const body = await response.json();
  if (!isRecord(body) || !isRecord(body.data) || !Array.isArray(body.data.domains)) {
    throw new Error("The live domain inventory response is malformed.");
  }
  const first = body.data.domains[0];
  if (!isRecord(first) || typeof first.domain !== "string" || first.domain === "") {
    throw new Error("The live tenant has no monitored domain for screen proof.");
  }
  return first.domain;
}

/** @param {string} domain */
function delegationExitSuccessBody(domain) {
  const policyId = "Test2026";
  const policyIdRecord = {
    kind: "mta-sts",
    name: `_mta-sts.${domain}`,
    type: "TXT",
    value: `v=STSv1; id=${policyId}`,
  };
  return {
    status: "ok",
    data: {
      bundle: {
        domain,
        directRecords: [
          {
            kind: "dmarc",
            name: `_dmarc.${domain}`,
            type: "TXT",
            value: `v=DMARC1; p=reject; rua=mailto:aggregate@${domain}`,
          },
          policyIdRecord,
          {
            kind: "tls-rpt",
            name: `_smtp._tls.${domain}`,
            type: "TXT",
            value: `v=TLSRPTv1; rua=mailto:tls@${domain}`,
          },
        ],
        retainedData: {
          mtaStsPolicy: {
            id: policyId,
            mode: "enforce",
            maxAgeSeconds: 86_400,
            mxPatterns: [`mx.${domain}`],
            publishedAt: "2026-09-21T00:00:00.000Z",
            policyUrl: `https://mta-sts.${domain}/.well-known/mta-sts.txt`,
            policyBody: `version: STSv1\r\nmode: enforce\r\nmx: mx.${domain}\r\nmax_age: 86400\r\n`,
            policyIdRecord,
            certificateHostname: `mta-sts.${domain}`,
            trustedCertificateRequired: true,
          },
          changeHistory: [],
        },
        procedure: [
          {
            order: 1,
            action: "download-exit-bundle",
            detail: "Save the records, MTA-STS policy, and change history outside the service.",
          },
          {
            order: 2,
            action: "prepare-direct-mta-sts-endpoint",
            detail: `Serve the exported policy at https://mta-sts.${domain}/.well-known/mta-sts.txt before changing DNS.`,
          },
          {
            order: 3,
            action: "publish-direct-records",
            detail: "Publish every exported TXT record in the customer-controlled DNS zone.",
          },
          {
            order: 4,
            action: "verify-direct-control",
            detail: "Read back the exact TXT records and fetch the direct MTA-STS policy endpoint.",
          },
          {
            order: 5,
            action: "remove-delegation",
            detail:
              "Remove the prior delegation only after direct records and policy serving verify.",
          },
        ],
        navigation: {
          id: "delegation-exit",
          label: "Exit and portability",
          route: `/domains/${domain}/exit`,
          summary: "Download direct DNS records, policy, and change history.",
        },
        requiresPlatformCooperation: false,
      },
    },
  };
}

/** @param {import('@playwright/test').Page} page */
async function firstAssessmentRun(page) {
  const environment = readHarnessEnvironment();
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...environment.accessHeaders },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domains = Array.isArray(domainsBody?.data?.domains) ? domainsBody.data.domains : [];
  for (const candidate of domains) {
    if (!isRecord(candidate) || typeof candidate.domain !== "string" || candidate.domain === "") {
      continue;
    }
    const response = await page.request.get(
      `/api/v1/assessments?policyDomain=${encodeURIComponent(candidate.domain)}&limit=1`,
      { headers: { accept: "application/json", ...environment.accessHeaders } },
    );
    expect(response.ok()).toBe(true);
    const body = await response.json();
    const run = Array.isArray(body?.data?.assessments) ? body.data.assessments[0] : undefined;
    const runId = isRecord(run) ? Reflect.get(run, "id") : undefined;
    if (typeof runId === "number" && Number.isSafeInteger(runId) && runId > 0) {
      return { policyDomain: candidate.domain, runId };
    }
  }
  throw new Error("No monitored domain carries a completed assessment for retry proof.");
}

/** @param {import('@playwright/test').Page} page */
async function firstDomainWithReports(page) {
  const environment = readHarnessEnvironment();
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json", ...environment.accessHeaders },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domains = Array.isArray(domainsBody?.data?.domains) ? domainsBody.data.domains : [];
  for (const candidate of domains) {
    if (!isRecord(candidate) || typeof candidate.domain !== "string" || candidate.domain === "") {
      continue;
    }
    const response = await page.request.get(
      `/api/v1/reports?policyDomain=${encodeURIComponent(candidate.domain)}&limit=1`,
      { headers: { accept: "application/json", ...environment.accessHeaders } },
    );
    expect(response.ok()).toBe(true);
    const body = await response.json();
    if (Array.isArray(body?.data?.reports) && body.data.reports.length > 0) {
      return candidate.domain;
    }
  }
  throw new Error("No monitored domain carries a report for retry proof.");
}

function createResponseGate() {
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  return {
    entered: entered.promise,
    hold() {
      entered.resolve(undefined);
      return response.promise;
    },
    release() {
      response.resolve(undefined);
    },
  };
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} label
 */
function loadingStatus(page, label) {
  const matcher = new RegExp(label, "u");
  return page
    .getByRole("status")
    .filter({ hasText: matcher })
    .or(page.getByRole("status", { name: matcher }));
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} screen
 */
async function expectNoHorizontalPageOverflow(page, screen) {
  const measurement = await page.evaluate(() => {
    const viewportWidth = globalThis.innerWidth;
    /** @param {Element} element */
    const describeAncestors = (element) => {
      const ancestors = [];
      let current = element.parentElement;
      while (current !== null && ancestors.length < 6) {
        ancestors.push({
          tag: current.tagName.toLowerCase(),
          id: current.id || null,
          role: current.getAttribute("role"),
          dataScreen: current.getAttribute("data-screen"),
          className: typeof current.className === "string" ? current.className : null,
          overflowX: globalThis.getComputedStyle(current).overflowX,
        });
        current = current.parentElement;
      }
      return ancestors;
    };
    /** @param {Element} element */
    const describeElement = (element) => {
      const rect = element.getBoundingClientRect();
      return {
        tag: element.tagName.toLowerCase(),
        id: element.id || null,
        role: element.getAttribute("role"),
        dataScreen: element.getAttribute("data-screen"),
        className: typeof element.className === "string" ? element.className : null,
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        width: Math.round(rect.width),
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        overflowX: globalThis.getComputedStyle(element).overflowX,
        ancestors: describeAncestors(element),
      };
    };
    const offenders = [...globalThis.document.body.querySelectorAll("*")]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.left < 0 || rect.right > viewportWidth;
      })
      .sort(
        (left, right) => right.getBoundingClientRect().right - left.getBoundingClientRect().right,
      )
      .slice(0, 12)
      .map(describeElement);
    const nearViewportEdge = [...globalThis.document.body.querySelectorAll("*")]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return (
          rect.right > viewportWidth &&
          rect.right <= globalThis.document.documentElement.scrollWidth + 1
        );
      })
      .sort(
        (left, right) => left.getBoundingClientRect().right - right.getBoundingClientRect().right,
      )
      .slice(0, 12)
      .map(describeElement);

    return {
      pageFits: globalThis.document.documentElement.scrollWidth <= viewportWidth,
      viewportWidth,
      documentScrollWidth: globalThis.document.documentElement.scrollWidth,
      body: describeElement(globalThis.document.body),
      offenders,
      nearViewportEdge,
    };
  });

  expect(measurement.pageFits, `${screen}: ${JSON.stringify(measurement)}`).toBe(true);
}

/** @param {import('@playwright/test').Locator} locator */
async function expectVisibleFocus(locator) {
  await expect(locator).toBeFocused();
  expect(
    await locator.evaluate((element) => {
      const style = globalThis.getComputedStyle(element);
      return style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0;
    }),
  ).toBe(true);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
