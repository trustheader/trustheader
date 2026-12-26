import { readFileSync } from "node:fs";
import { chromium, expect } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, it } from "vitest";

let browser;
let script;

beforeAll(async () => {
  const result = await build({
    stdin: { contents: fixture, loader: "jsx", resolveDir: process.cwd() },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"development"' },
  });
  script = result.outputFiles[0].text;
  browser = await chromium.launch();
}, 30_000);

afterAll(async () => browser?.close());

async function withConsole(path, run) {
  const page = await browser.newPage();
  try {
    await page.route("**/*", (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/fixture.js") {
        return route.fulfill({ contentType: "text/javascript", body: script });
      }
      if (pathname === "/console.css") {
        return route.fulfill({
          contentType: "text/css",
          body: readFileSync("src/client/console.css", "utf8"),
        });
      }
      if (!route.request().isNavigationRequest()) return route.abort();
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html lang="en"><link rel="stylesheet" href="/console.css"><main class="main-content" id="root"></main><script src="/fixture.js"></script></html>',
      });
    });
    await page.goto(`https://console.example.invalid${path}`);
    await run(page);
  } finally {
    await page.close();
  }
}

it("contains keyboard focus and restores the opener of each Reports and Scheduled Exports prompt", async () => {
  await withConsole("/reports?tab=triage", async (page) => {
    await page.getByRole("button", { name: "Open failure report" }).press("Enter");
    await exerciseDialog(page, "Delete failure report", "Keep report");
    await exerciseDialog(page, "Purge failure reports for this domain", "Keep domain reports");
  });
  await withConsole("/scheduled-exports", async (page) => {
    await exerciseDialog(page, "Remove schedule", "Cancel");
    await page.getByRole("button", { name: "Remove schedule", exact: true }).press("Enter");
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Remove schedule" })
      .press("Enter");
    await expect(page.getByText("Scheduled export removed.", { exact: true })).toBeFocused();
  });
}, 30_000);

async function exerciseDialog(page, triggerName, cancelName) {
  const trigger = page.getByRole("button", { name: triggerName, exact: true });
  const dialog = page.getByRole("alertdialog");
  await trigger.press("Enter");
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  await expect(dialog).toHaveAccessibleName(/\S/u);
  await expect(dialog).toHaveAccessibleDescription(/\S/u);
  const cancel = dialog.getByRole("button", { name: cancelName });
  await expect(cancel).toBeFocused();
  for (const key of ["Tab", "Tab", "Shift+Tab", "Shift+Tab"]) {
    await page.keyboard.press(key);
    await expect(dialog.locator(":focus")).toHaveCount(1);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.press("Enter");
  await cancel.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
}

it("keeps the purge prompt open while busy and announces a rejected purge inside it", async () => {
  await withConsole("/reports?tab=triage", async (page) => {
    const opener = page.getByRole("button", { name: "Purge failure reports for this domain" });
    await opener.press("Enter");
    const dialog = page.getByRole("alertdialog");
    await dialog.getByRole("textbox").fill("example.invalid");
    await dialog.getByRole("button", { name: "Purge up to 16 failure reports" }).press("Enter");
    await expect(dialog.getByRole("button", { name: "Purging…" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Keep domain reports" })).toBeDisabled();
    await page.evaluate(() => window.dispatchEvent(new Event("reject-fixture-purge")));
    await expect(dialog.getByRole("alert")).toHaveText("The purge was rejected.");
    await dialog.getByRole("button", { name: "Keep domain reports" }).press("Enter");
    await expect(opener).toBeFocused();
  });
});

it.each(["reports", "alignment"])(
  "focuses the report import heading from the %s tab",
  async (tab) => {
    await withConsole(`/reports?tab=${tab}`, async (page) => {
      await page.getByRole("button", { name: "Import reports" }).press("Enter");
      await expect(page.getByRole("heading", { name: "Import report files" })).toBeFocused();
    });
  },
);

it("keeps focus after the last lookalike is dismissed, a role is removed and capture opens", async () => {
  await withConsole("/lookalikes", async (page) => {
    await page
      .getByRole("button", { name: "Dismiss certificate for candidate.example.invalid" })
      .press("Enter");
    await expect(page.getByText("No open findings.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Lookalike certificates" })).toBeFocused();
  });
  await withConsole("/roles", async (page) => {
    await page.getByRole("button", { name: "Edit role for example-identity" }).press("Enter");
    const remove = page.getByRole("button", { name: "Remove role assignment" });
    await remove.press("Enter");
    await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(remove).toBeFocused();
    await remove.press("Enter");
    await page.getByRole("button", { name: "Confirm remove" }).press("Enter");
    await expect(page.getByText("No stored role assignments.")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Identity key" })).toBeFocused();
  });
  await withConsole("/capture", async (page) => {
    await page.getByRole("button", { name: "Open capture window" }).press("Enter");
    await expect(page.getByText(/Active until/u)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Temporary structure capture" })).toBeFocused();
  });
}, 30_000);

it.each(["light", "dark"])(
  "underlines prose and data links without hover in %s mode",
  async (theme) => {
    await withConsole("/links", async (page) => {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      for (const link of [
        page.getByRole("link", { name: "Open run 42" }),
        page.getByRole("region", { name: "Assessment history" }).getByRole("link"),
        page.getByRole("link", { name: "Read this check" }),
        page.getByRole("link", { name: "192.0.2.10" }),
        page.getByRole("link", { name: "Download original archived bytes" }),
      ]) {
        await expect(link).toBeVisible();
        await expect(link).toHaveCSS("text-decoration-line", "underline");
      }
    });
  },
);

it("describes just the invalid source-context input and removes the error after correction", async () => {
  await withConsole("/source-context", async (page) => {
    const tags = page.getByRole("textbox", { name: /Tags/u });
    const alert = page.getByRole("alert");
    const save = page.getByRole("button", { name: "Save context" });
    await tags.fill(Array.from({ length: 17 }, (_, index) => `tag-${index}`).join(","));
    await save.press("Enter");
    await expect(alert).toHaveText("Use no more than 16 tags.");
    await expect(tags).toHaveAttribute("aria-invalid", "true");
    await expect(tags).toHaveAccessibleDescription(/Use no more than 16 tags\./u);
    await expect(page.getByRole("textbox", { name: /Operator note/u })).not.toHaveAttribute(
      "aria-invalid",
      "true",
    );
    await tags.fill("transactional");
    await save.press("Enter");
    await expect(alert).toHaveCount(0);
    await expect(tags).not.toHaveAttribute("aria-invalid", "true");
  });
});

it("describes the missing authenticity override reason and clears the error on edit", async () => {
  await withConsole("/reports", async (page) => {
    await page.getByRole("button", { name: "Receipt evidence" }).press("Enter");
    const reason = page.getByRole("textbox", { name: "Operator reason" });
    await page.getByRole("button", { name: "Include in future analytics" }).press("Enter");
    await expect(reason).toHaveAttribute("aria-invalid", "true");
    await expect(reason).toHaveAccessibleDescription(
      "Enter a non-empty operator reason before saving an override.",
    );
    await reason.fill("Reviewed evidence.");
    await expect(reason).not.toHaveAttribute("aria-invalid", "true");
  });
});

const fixture = `
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AssessmentRunControls } from "./src/client/assessment-surface.jsx";
import DomainLookalikes from "./src/client/domain-lookalikes.jsx";
import InboundCaptureWindow from "./src/client/inbound-capture.jsx";
import ReportsPage from "./src/client/reports.jsx";
import RolesPage from "./src/client/roles.jsx";
import ScheduledExportsPage from "./src/client/scheduled-exports.jsx";
import { StatusAnnouncerProvider } from "./src/client/status-announcer.jsx";
import { AssessmentHistory, AssessmentPostureTiles } from "./src/features/assessments/assessment-surface.jsx";
import { ReportBrowserView, SourceVolumeView } from "./src/features/reports/views.js";
import { SourceContextEditor } from "./src/features/sources/source-drilldown.jsx";

const domain = "example.invalid";
const date = "2026-08-20T00:00:00Z";
const archived = {
  id: 42, policyDomain: domain, reporterName: "Example receiver", reportType: "dmarc-aggregate",
  periodStart: 1787184000, periodEnd: 1787270400, receivedAt: date, recordCount: 1,
  warnings: { state: "present", items: [] },
  archive: { state: "available", downloadHref: "/archive/42" },
  authenticity: { evidenceRecorded: true, excludedFromAnalyticsByDefault: true, label: "Low", reasons: [] },
};
const discarded = { state: "redacted", retainedValue: null, reason: "Discarded." };
const failure = {
  id: 17, title: "Example failure", authFailure: [], receivedAt: date, feedbackType: "auth-failure",
  schemaGeneration: "v1", messageBody: discarded, subject: discarded, unnamedHeaders: discarded,
  originalMailFrom: { state: "not-present" }, originalRecipient: { state: "not-present" },
};
const ok = (data) => Response.json({ status: "ok", data });
const reports = async (path, { method } = {}) => {
  if (method === "DELETE" && path.startsWith("/api/v1/failure-reports?")) {
    await new Promise((resolve) => addEventListener("reject-fixture-purge", resolve, { once: true }));
    return Response.json({ status: "error", error: { message: "The purge was rejected." } }, { status: 409 });
  }
  if (path === "/api/v1/failure-reports/17") return ok({ failureReport: failure });
  if (path === "/api/v1/reports/42") return ok({ report: archived });
  if (path.startsWith("/api/v1/reports/42/records?")) return ok({ availability: "available", rows: [], nextOffset: null });
  if (path === "/api/v1/reports/42/evidence") return ok({ evidence: {
    reportId: 42, receivedAt: date, detectedFormat: "dmarc-aggregate", schemaGeneration: "v1",
    evidenceRecorded: false, reason: "predates-evidence-capture", rawSize: null, sha256: null,
    warnings: null, authenticity: null,
  }});
  throw new Error("Unexpected report request");
};
let assignments = [{ identityKey: "example-identity", role: "viewer", updatedAt: date, updatedBy: "example-admin" }];
const roles = async (_path, { method } = {}) => {
  if (method === "DELETE") {
    assignments = [];
    return ok({ removed: true });
  }
  return ok({ assignments, authorizationBootstrapOpen: false, configuredAdmins: [], currentIdentity: { identityKey: "example-admin", role: "admin" } });
};
const schedule = {
  scheduleId: "schedule", tenantId: "example-tenant", scope: { kind: "all-domains" },
  cadence: { unit: "day", interval: 1, atUtc: "07:30" }, anchorAt: date, enabled: true, emailChannelId: null,
};
let scheduleRemoved = false;
const schedules = async (path, { method } = {}) => {
  if (method === "DELETE") {
    scheduleRemoved = true;
    return ok({ removed: true });
  }
  return path.endsWith("/schedule")
    ? ok({ schedule, runs: [], artifacts: [] })
    : ok({ schedules: scheduleRemoved ? [] : [schedule] });
};
const capture = async (_path, { method } = {}) => method === "POST" ? ok({
  state: "active", openedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 300000).toISOString(),
}) : ok({ window: null });
const lookalikes = async (_path, { method } = {}) => method === "POST" ? ok({ dismissed: true }) : ok({
  findings: [{ id: 1, candidate: "candidate.example.invalid", techniques: "Typosquat", source: "Example log", observed_at: date, expires_at: date }],
});

function Reports() {
  const [search, setSearch] = useState(location.search);
  useEffect(() => {
    const sync = () => setSearch(location.search);
    addEventListener("console-navigation", sync);
    return () => removeEventListener("console-navigation", sync);
  }, []);
  return <ReportsPage search={search} request={reports} policyDomain={domain} filters={{ policyDomain: domain }}
    reports={[archived]} failureReports={[failure]} failureReportPrivacy={{ retained: "Retained fields." }}
    triageItems={[]} sourceVolume={{rows: []}} alignment={{totalMessages: 0}} importOutcomes={[]} />;
}
const screens = {
  "/reports": <Reports />,
  "/scheduled-exports": <ScheduledExportsPage request={schedules} />,
  "/roles": <RolesPage request={roles} />,
  "/lookalikes": <DomainLookalikes domain={domain} request={lookalikes} />,
  "/capture": <InboundCaptureWindow request={capture} />,
  "/source-context": <SourceContextEditor decision={{ tags: [], note: null, mutedUntil: null }} onSave={() => {}} />,
  "/links": <>
    <AssessmentRunControls policyDomain={domain} state={{ status: "ready", trigger: { kind: "success", message: "Run complete.", runId: 42 } }} />
    <AssessmentHistory history={[{ runId: 42, policyDomain: domain, startedAt: date, outcome: "complete", score: 90, grade: "A", scoreChange: 1, repeatCount: 1 }]} />
    <AssessmentPostureTiles detail={{ groups: [{ findings: [{
      checkId: "example-check", catalogueAnchor: "example-entry", title: "Example check", category: "DNS", severity: "low",
      status: "pass", detail: null, observed: null, expected: null, remediation: "No change needed.",
    }] }] }} />
    <SourceVolumeView projection={{ rows: [{ sourceIp: "192.0.2.10", sourceHref: "/sources/192.0.2.10", providerName: null, totalMessages: 1, passMessages: 1, failMessages: 0, unknownMessages: 0, alignedPassRate: 100 }], longTail: null }} />
    <ReportBrowserView section="reports" filters={{ policyDomain: domain }} reports={[archived]} />
  </>,
};
createRoot(document.getElementById("root")).render(<StatusAnnouncerProvider>{screens[location.pathname]}</StatusAnnouncerProvider>);
`;
