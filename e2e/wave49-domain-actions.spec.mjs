import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];

/** @typedef {{ status: string, checkedAt: string, records: unknown[], missingRecords: unknown[] }} Verification */
/** @typedef {{ domain: string, reportAddress: string, ingestMode: string, isActive: boolean, intentionallyNonSending: boolean | null, health: unknown, observedMessageCount: number, requiredRecords: unknown[], recommendation: unknown, verification: Verification | null, removal: { summary: string } }} DomainDetailFixture */
/** @typedef {{ domain: string, removed: boolean, detail: DomainDetailFixture }} DomainState */

for (const theme of themes) {
  test(`domain actions render their intercepted outcomes in ${theme}`, async ({ page }) => {
    await configureAppearance(page, theme);
    const state = domainState();
    const mutations = await installFixtures(page, state);

    await page.goto("/domains/new", { waitUntil: "domcontentloaded" });
    const add = page.locator('[data-v2-editor="domain-add"]');
    await expect(add).toBeVisible();
    await add.getByLabel("Monitored domain", { exact: true }).fill(state.domain);
    await add.getByRole("radio", { name: "Per-domain routing" }).check();
    await add.getByRole("button", { name: "Add domain", exact: true }).click();

    const detailScreen = page.locator('[data-v2-detail="domains"]');
    await expect(detailScreen).toBeVisible();
    await expect(
      detailScreen.getByRole("heading", { name: "DNS records for example.invalid" }),
    ).toBeVisible();
    await expect(detailScreen).toContainText("reports@example.invalid");

    await detailScreen
      .getByRole("button", { name: `Verify DNS now for ${state.domain}`, exact: true })
      .click();
    await expect(page.locator(`[data-domain-verification="verified"]`)).toBeVisible();
    await expect(page.locator('p[role="status"]').filter({ hasText: "is verified" })).toBeVisible();
    await assertContrast(detailScreen);

    await detailScreen.getByLabel("Ingest mode", { exact: true }).selectOption("central");
    await detailScreen.getByRole("button", { name: "Preview changes", exact: true }).click();
    await expect(detailScreen.getByText("Report address changes", { exact: true })).toBeVisible();
    await detailScreen.getByRole("button", { name: "Review address change", exact: true }).click();
    const changeDialog = page.getByRole("alertdialog", {
      name: "Confirm address change",
    });
    await expect(changeDialog).toBeVisible();
    await expect(changeDialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await assertContrast(changeDialog);
    await changeDialog.getByRole("button", { name: "Confirm address change", exact: true }).click();
    await detailScreen.getByRole("button", { name: "Apply changes", exact: true }).click();
    await expect(page.locator('p[role="status"]').filter({ hasText: "was updated" })).toBeVisible();

    await detailScreen.getByRole("button", { name: "Remove domain", exact: true }).click();
    const removeDialog = page.getByRole("alertdialog", {
      name: "Remove monitored domain",
    });
    await expect(removeDialog).toBeVisible();
    await expect(removeDialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await assertContrast(removeDialog);
    await removeDialog.getByRole("button", { name: "Remove domain", exact: true }).click();
    await expect(page.locator('[data-v2-list="domains"]')).toBeVisible();
    await expect(page.getByRole("heading", { name: "No monitored domains yet" })).toBeVisible();
    await expect(page.getByText(state.domain, { exact: true })).toHaveCount(0);

    expect(mutations).toEqual([
      "POST /api/v1/domains",
      "POST /api/v1/domains/example.invalid/verify",
      "PATCH /api/v1/domains/example.invalid",
      "PATCH /api/v1/domains/example.invalid",
      "DELETE /api/v1/domains/example.invalid",
    ]);
    await assertContrast(page.locator('[data-screen="domains"]'));
    test.info().annotations.push({
      type: "renderer-only",
      description:
        "All domain mutations were intercepted with shape-only responses; no service mutation ran.",
    });
  });
}

/** @returns {DomainState} */
function domainState() {
  return {
    domain: "example.invalid",
    removed: false,
    detail: {
      domain: "example.invalid",
      reportAddress: "reports@example.invalid",
      ingestMode: "per-zone",
      isActive: true,
      intentionallyNonSending: null,
      health: null,
      observedMessageCount: 0,
      requiredRecords: [],
      recommendation: null,
      verification: null,
      removal: { summary: "Reports and assessments are retained." },
    },
  };
}

/** @param {import("@playwright/test").Page} page @param {DomainState} state */
async function installFixtures(page, state) {
  /** @type {string[]} */
  const mutations = [];
  await page.route(
    "**/api/**",
    /** @param {import("@playwright/test").Route} route */ async (route) => {
      const { detail, removed } = state;
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      if (request.method() !== "GET") {
        mutations.push(`${request.method()} ${path}`);
        if (request.method() === "POST" && path === "/api/v1/domains") {
          const body = request.postDataJSON();
          expect(body.ingestMode, "domain creation must submit the selected ingest mode").toBe(
            "per-zone",
          );
          state.detail.ingestMode = body.ingestMode;
          await fulfill(route, { domain: detail });
          return;
        }
        if (request.method() === "POST" && path.endsWith("/verify")) {
          state.detail.verification = verified();
          await fulfill(route, { verification: state.detail.verification });
          return;
        }
        if (request.method() === "PATCH") {
          const body = JSON.parse(request.postData() ?? "{}");
          if (body.preview === true) {
            await fulfill(route, { change: changePreview() });
          } else {
            state.detail.ingestMode = body.ingestMode;
            state.detail.reportAddress = "token@reports.example.invalid";
            await fulfill(route, { domain: detail });
          }
          return;
        }
        if (request.method() === "DELETE") {
          state.removed = true;
          await fulfill(route, { removal: state.detail.removal });
          return;
        }
        throw new Error(`Unexpected intercepted mutation: ${request.method()} ${path}`);
      }
      if (path === "/api/v1/domains") {
        await fulfill(route, {
          domains: removed ? [] : [listDomain(detail)],
        });
        return;
      }
      if (path === "/api/v1/domains/example.invalid") {
        await fulfill(route, { domain: detail });
        return;
      }
      if (path === "/api/v1/mta-sts/preview") {
        await fulfill(route, {
          preview: {
            mode: "none",
            mx: ["mx.example.invalid"],
            dnsRecord: "_mta-sts TXT",
            body: "version: STSv1",
          },
        });
        return;
      }
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ status: "error" }),
      });
    },
  );
  return mutations;
}

/** @param {import("@playwright/test").Route} route @param {unknown} data */
async function fulfill(route, data) {
  await route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ apiVersion: "v1", status: "ok", data }),
  });
}

/** @param {DomainDetailFixture} detail */
function listDomain(detail) {
  const { domain, reportAddress } = detail;
  return {
    domain,
    ingestMode: detail.ingestMode,
    reportingDomain: "reports.example.invalid",
    reportAddress,
    addedAt: "2026-09-01T00:00:00.000Z",
    reportExpectationStartedAt: "2026-09-01T00:00:00.000Z",
    isActive: detail.isActive,
    intentionallyNonSending: detail.intentionallyNonSending,
    health: detail.health,
  };
}

/** @returns {Verification} */
function verified() {
  return {
    status: "verified",
    checkedAt: "2026-09-07T00:00:00.000Z",
    records: [],
    missingRecords: [],
  };
}

function changePreview() {
  return {
    currentIngestMode: "per-zone",
    requestedIngestMode: "central",
    currentIsActive: true,
    requestedIsActive: true,
    currentReportAddress: "reports@example.invalid",
    resultingReportAddress: "token@reports.example.invalid",
    effect: "report-address-changed",
    consequence: "Changing ingest mode changes the report address.",
    requiredRecordChanges: [],
  };
}

/** @param {import("@playwright/test").Page} page @param {"light" | "dark"} theme */
async function configureAppearance(page, theme) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript(
    /** @param {"light" | "dark"} value */
    (value) => localStorage.setItem("trustheader-theme", value),
    theme,
  );
}

/** @param {import("@playwright/test").Locator} locator */
async function assertContrast(locator) {
  const samples = await textContrast(locator);
  expect(samples.length).toBeGreaterThan(0);
  for (const sample of samples)
    expect(sample.ratio, `${sample.tag} must meet AA.`).toBeGreaterThanOrEqual(4.5);
}
