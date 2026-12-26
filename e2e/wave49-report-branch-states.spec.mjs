import { expect, test } from "@playwright/test";

import { readHarnessEnvironment } from "./harness-environment.mjs";
import { textContrast } from "./visual-measurements.mjs";

const { accessHeaders } = readHarnessEnvironment();
test.use({ extraHTTPHeaders: accessHeaders });

/** @type {readonly ("light" | "dark")[]} */
const themes = ["light", "dark"];
const syntheticDomain = "synthetic.invalid";
const failureReportId = 17;

const deletionNotice =
  "Permanently deletes this failure report's report row, minimized failure detail, warnings, authenticity evidence, override history, replay state, any triage rows for the same archived object, and the raw archived object. It retains only a content-free purge tombstone. Other reports and archived objects are not removed.";
const domainPurgeNotice =
  "Permanently deletes up to 16 failure reports for this policy domain per request. Each deletion removes the same raw and derived data as single-report deletion. Reports for other policy domains are not removed; repeat only when the result says more remain.";

for (const theme of themes) {
  test(`Reports renders import success and triage detail locally in ${theme}`, async ({ page }) => {
    await configureAppearance(page, theme);
    const mutations = await installReportFixtures(page, {
      triageItems: [triageFixture()],
      onMutation: async (route, request, path) => {
        if (
          request.method() !== "POST" ||
          path !== "/api/v1/reports/import?policyDomain=synthetic.invalid"
        ) {
          throw new Error(`Unexpected mutation: ${request.method()} ${path}`);
        }
        await fulfill(route, {
          import: {
            source: "operator-upload",
            objectKey: "raw/dmarc-aggregate/synthetic.invalid/report.xml",
            detectedFormat: "dmarc-aggregate",
            rawSize: 42,
            sha256: "a".repeat(64),
            queued: true,
            rejectedReason: null,
          },
        });
      },
    });

    await page.goto(`/reports?policyDomain=${syntheticDomain}`, {
      waitUntil: "domcontentloaded",
    });
    const screen = page.locator('[data-screen="reports"]');
    await screen.getByLabel("Select report files", { exact: true }).setInputFiles({
      name: "synthetic-report.xml",
      mimeType: "application/xml",
      buffer: Buffer.from("<feedback><report_metadata /></feedback>"),
    });

    const outcome = screen
      .getByRole("list", { name: "Report import outcomes", exact: true })
      .getByRole("listitem");
    await expect(outcome).toContainText("synthetic-report.xml");
    await expect(outcome.getByRole("status")).toContainText("Queued for parsing.");
    await expect(outcome).toContainText("operator-upload");
    await expect(outcome).toContainText("raw/dmarc-aggregate/synthetic.invalid/report.xml");
    await expect(outcome).toContainText("dmarc-aggregate");
    await expect(outcome).toContainText("42 bytes");
    await expect(outcome).toContainText("a".repeat(64));

    await screen.getByRole("tab", { name: "Needs triage", exact: true }).click();
    const triage = screen.getByRole("list", { name: "Payloads needing triage", exact: true });
    await expect(triage).toBeVisible();
    await expect(triage).toContainText("Malformed payload");
    await expect(triage).toContainText("synthetic-xml-invalid");
    await expect(triage).toContainText("Synthetic XML payload could not be parsed.");
    await expect(triage).toContainText("Reprocessing: pending");

    expect(mutations).toEqual(["POST /api/v1/reports/import?policyDomain=synthetic.invalid"]);
    await assertContrast(screen);
    rendererOnlyAnnotation(
      "The import response was fulfilled locally; this proves neither parsing nor archived storage.",
    );
  });

  test(`Reports renders single failure-report confirmation and deletion locally in ${theme}`, async ({
    page,
  }) => {
    await configureAppearance(page, theme);
    const mutations = await installReportFixtures(page, {
      failureReports: [failureSummary()],
      onMutation: async (route, request, path) => {
        if (request.method() !== "DELETE" || path !== "/api/v1/failure-reports/17") {
          throw new Error(`Unexpected mutation: ${request.method()} ${path}`);
        }
        await fulfill(route, { purge: { status: "purged", reportId: failureReportId } });
      },
    });

    await page.goto(`/reports?policyDomain=${syntheticDomain}`, {
      waitUntil: "domcontentloaded",
    });
    const screen = page.locator('[data-screen="reports"]');
    await screen.getByRole("tab", { name: "Needs triage", exact: true }).click();
    await screen.getByRole("button", { name: "Open failure report", exact: true }).click();

    const detail = page.locator("#failure-report-detail");
    await expect(detail).toBeFocused();
    await expect(detail.getByRole("heading", { name: "Failure report 17" })).toBeVisible();
    await expect(detail).toContainText("sender.synthetic.invalid");
    await expect(detail).toContainText("recipient.synthetic.invalid");
    await expect(detail).toContainText("Message content was discarded on receipt.");
    await expect(detail).not.toContainText("discarded-local-part");
    await expect(detail).not.toContainText("synthetic private body");

    await detail.getByRole("button", { name: "Delete failure report", exact: true }).click();
    let dialog = detail.getByRole("alertdialog");
    await assertDestructiveDialog(dialog, "failure-report-delete-consequence", deletionNotice);
    await dialog.getByRole("button", { name: "Keep report", exact: true }).click();
    await expect(detail).toBeFocused();
    await expect(
      screen.getByRole("button", { name: "Open failure report", exact: true }),
    ).toBeVisible();

    await detail.getByRole("button", { name: "Delete failure report", exact: true }).click();
    dialog = detail.getByRole("alertdialog");
    await assertDestructiveDialog(dialog, "failure-report-delete-consequence", deletionNotice);
    await dialog.getByRole("button", { name: "Permanently delete report", exact: true }).click();

    const status = screen.getByRole("status").filter({
      hasText:
        "Failure report 17 was permanently deleted. Other reports and archived objects were left unchanged.",
    });
    await expect(status).toHaveText(
      "Failure report 17 was permanently deleted. Other reports and archived objects were left unchanged.",
    );
    await expect(status).toBeFocused();
    expect(mutations).toEqual(["DELETE /api/v1/failure-reports/17"]);
    await assertContrast(screen);
    rendererOnlyAnnotation(
      "The single-report deletion response was fulfilled locally; backend deletion and persistence are not proven.",
    );
  });

  test(`Reports renders bounded domain purge confirmation and result locally in ${theme}`, async ({
    page,
  }) => {
    await configureAppearance(page, theme);
    const mutations = await installReportFixtures(page, {
      failureReports: [failureSummary()],
      onMutation: async (route, request, path) => {
        if (
          request.method() !== "DELETE" ||
          path !== "/api/v1/failure-reports?policyDomain=synthetic.invalid&limit=16"
        ) {
          throw new Error(`Unexpected mutation: ${request.method()} ${path}`);
        }
        await fulfill(route, { purge: { purgedReportIds: [failureReportId], hasMore: false } });
      },
    });

    await page.goto(`/reports?policyDomain=${syntheticDomain}`, {
      waitUntil: "domcontentloaded",
    });
    const screen = page.locator('[data-screen="reports"]');
    await screen.getByRole("tab", { name: "Needs triage", exact: true }).click();
    await screen
      .getByRole("button", { name: "Purge failure reports for this domain", exact: true })
      .click();

    const dialog = screen.getByRole("alertdialog");
    await assertDestructiveDialog(
      dialog,
      "failure-report-domain-purge-consequence",
      domainPurgeNotice,
    );
    const confirm = dialog.getByRole("button", {
      name: "Purge up to 16 failure reports",
      exact: true,
    });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel(`Type ${syntheticDomain} to confirm`).fill(syntheticDomain);
    await expect(confirm).toBeEnabled();
    await confirm.click();

    const status = screen.getByRole("status").filter({
      hasText: "1 failure report was permanently deleted. No further bounded purge is required.",
    });
    await expect(status).toHaveText(
      "1 failure report was permanently deleted. No further bounded purge is required.",
    );
    expect(mutations).toEqual([
      "DELETE /api/v1/failure-reports?policyDomain=synthetic.invalid&limit=16",
    ]);
    await assertContrast(screen);
    rendererOnlyAnnotation(
      "The bounded purge response was fulfilled locally; backend deletion and persistence are not proven.",
    );
  });
}

/** @param {import("@playwright/test").Page} page @param {"light" | "dark"} theme */
async function configureAppearance(page, theme) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((value) => localStorage.setItem("trustheader-theme", value), theme);
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {{
 *   triageItems?: object[],
 *   failureReports?: object[],
 *   onMutation: (
 *     route: import("@playwright/test").Route,
 *     request: import("@playwright/test").Request,
 *     path: string,
 *   ) => Promise<void>,
 * }} options
 */
async function installReportFixtures(page, { triageItems = [], failureReports = [], onMutation }) {
  /** @type {string[]} */
  const mutations = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = `${url.pathname}${url.search}`;
    if (request.method() !== "GET") {
      mutations.push(`${request.method()} ${path}`);
      await onMutation(route, request, path);
      return;
    }

    if (url.pathname === "/api/v1/domains") {
      await fulfill(route, { domains: [{ domain: syntheticDomain }] });
      return;
    }
    if (
      url.pathname === "/api/v1/report-surface" &&
      url.search === "?policyDomain=synthetic.invalid"
    ) {
      await fulfill(route, reportSurfaceFixture(triageItems, failureReports));
      return;
    }
    if (
      url.pathname === "/api/v1/reports" &&
      url.searchParams.get("policyDomain") === syntheticDomain &&
      url.searchParams.get("limit") !== null
    ) {
      await fulfill(route, { reports: [], nextCursor: null });
      return;
    }
    if (url.pathname === "/api/v1/reports/import-status") {
      await fulfill(route, {
        importStatus: {
          objectKey:
            url.searchParams.get("objectKey") ?? "raw/unknown/synthetic.invalid/report.xml",
          state: "pending",
          reports: [],
          triageItems: [],
          receipt: null,
        },
      });
      return;
    }
    if (path === "/api/v1/source-entities") {
      await fulfill(route, { entities: [] });
      return;
    }
    if (path === "/api/v1/failure-reports/17") {
      await fulfill(route, { failureReport: failureDetail() });
      return;
    }
    throw new Error(`Unexpected report API request: GET ${path}`);
  });
  return mutations;
}

/** @param {import("@playwright/test").Route} route @param {object} data */
async function fulfill(route, data) {
  await route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ apiVersion: "v1", status: "ok", data }),
  });
}

/** @param {object[]} triageItems @param {object[]} failureReports */
function reportSurfaceFixture(triageItems, failureReports) {
  return {
    reports: [],
    failureReports,
    failureReportPrivacy: {
      retained: "Authentication and domain fields are retained.",
      discarded: "Local-parts and message content are discarded.",
      rawArchive: "Raw failure reports expire with derived data.",
    },
    triageItems,
    sourceVolume: { rows: [], longTail: null },
    alignment: {
      totalMessages: 0,
      compliantMessages: 0,
      failedMessages: 0,
      unknownMessages: 0,
      alignedPassRate: null,
      buckets: [],
    },
  };
}

function triageFixture() {
  return {
    id: 49,
    objectKey: "raw/unknown/synthetic.invalid/payload.bin",
    reportTypeHint: "unknown",
    detectedReportType: null,
    kind: "malformed",
    receivedAt: "2026-09-07T12:00:00.000Z",
    errorCode: "synthetic-xml-invalid",
    errorDetail: "Synthetic XML payload could not be parsed.",
    reprocessStatus: "pending",
  };
}

function failureSummary() {
  return {
    id: failureReportId,
    title: "Synthetic source",
    receivedAt: "2026-09-07T12:00:00.000Z",
    authFailure: ["dmarc"],
  };
}

function failureDetail() {
  return {
    id: failureReportId,
    title: "Synthetic source",
    receivedAt: "2026-09-07T12:00:00.000Z",
    feedbackType: "auth-failure",
    authFailure: ["dmarc"],
    identityAlignment: null,
    deliveryResult: null,
    reportedDomain: syntheticDomain,
    sourceIp: "192.0.2.17",
    arrivalDate: null,
    originalEnvelopeId: null,
    originalMailFromDomain: "sender.synthetic.invalid",
    originalRcptToDomain: "recipient.synthetic.invalid",
    dkimDomain: null,
    dkimSelector: null,
    dkimIdentityDomain: null,
    spfDns: null,
    schemaGeneration: "rfc9991",
    originalMailFrom: redactedDomain("sender.synthetic.invalid"),
    originalRecipient: redactedDomain("recipient.synthetic.invalid"),
    messageBody: discarded("Message content was discarded on receipt."),
    subject: discarded("The subject was discarded on receipt."),
    unnamedHeaders: discarded("Unnamed headers were discarded on receipt."),
    body: "synthetic private body",
    originalRecipientAddress: "discarded-local-part@recipient.synthetic.invalid",
  };
}

/** @param {string} reason */
function discarded(reason) {
  return { state: "redacted", retainedValue: null, reason };
}

/** @param {string} domain */
function redactedDomain(domain) {
  return {
    state: "redacted",
    retainedValue: domain,
    reason: "The local-part was discarded on receipt.",
  };
}

/**
 * @param {import("@playwright/test").Locator} dialog
 * @param {string} descriptionId
 * @param {string} consequence
 */
async function assertDestructiveDialog(dialog, descriptionId, consequence) {
  await expect(
    dialog.getByRole("button", { name: /^Keep (?:domain reports|report)$/u }),
  ).toBeFocused();
  await expect(dialog).toHaveAttribute("aria-describedby", descriptionId);
  await expect(dialog.locator(`#${descriptionId}`)).toHaveText(consequence);
  await assertContrast(dialog);
}

/** @param {import("@playwright/test").Locator} locator */
async function assertContrast(locator) {
  const samples = await textContrast(locator);
  expect(samples.length).toBeGreaterThan(0);
  for (const sample of samples)
    expect(sample.ratio, `${sample.tag} must meet AA.`).toBeGreaterThanOrEqual(4.5);
}

/** @param {string} description */
function rendererOnlyAnnotation(description) {
  test.info().annotations.push({ type: "renderer-only", description });
}
