import { chromium, expect as expectBrowser } from "@playwright/test";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  artifactFormatLabel,
  buildScheduledExportInput,
  buildScheduledExportTimePatch,
  loadScheduledExport,
  loadScheduledExports,
  ScheduledExportDownloadState,
  ScheduledExportsGuidance,
  SelectedScheduleActions,
  scheduledExportApiRequest,
} from "../../src/client/scheduled-exports.jsx";

describe("scheduled export client contract", () => {
  it("labels the stakeholder artifact as a formatted HTML report", () => {
    expect(artifactFormatLabel("stakeholder")).toBe("Formatted HTML");
    expect(artifactFormatLabel("technical")).toBe("Technical Markdown");
    expect(artifactFormatLabel("csv")).toBe("CSV");
  });

  it("explains schedule creation and management consequences", () => {
    const markup = renderToStaticMarkup(createElement(ScheduledExportsGuidance));

    expect(markup).toContain("What this page can do");
    expect(markup).toContain("Selecting a schedule only changes which completed files are shown");
    expect(markup).toContain("Refresh reloads the list");
    expect(markup).toContain("Creating a schedule establishes its first reporting boundary");
    expect(markup).toContain("Removing a schedule is permanent");
    expect(markup).toContain('aria-controls="scheduled-exports-guidance-content"');
  });

  it("announces an operation-specific loading state while retrying downloads", () => {
    const markup = renderToStaticMarkup(
      createElement(ScheduledExportDownloadState, {
        schedule: schedule(),
        detailState: { status: "loading" },
      }),
    );

    expect(markup).toContain('role="status"');
    expect(markup).toContain("Loading downloads");
  });

  it("places schedule actions in a named region and describes removal consequences", () => {
    const markup = renderToStaticMarkup(
      createElement(SelectedScheduleActions, {
        schedule: { ...schedule(), enabled: false },
        onUpdateTime: () => {},
        onToggle: () => {},
        onRemove: () => {},
      }),
    );

    expect(markup).toContain('data-section="selected-schedule"');
    expect(markup).toContain('aria-labelledby="selected-schedule-title"');
    expect(markup).toContain('<h2 id="selected-schedule-title">Selected schedule</h2>');
    expect(markup).toContain("Resume schedule");
    expect(markup).toContain("Update UTC time");
    expect(markup).toContain("Remove schedule");
    expect(markup).toContain("Removing this schedule stops its future reports");
    expect(markup).toContain("Already-generated download files will no longer be available");
    expect(markup).toContain('aria-describedby="remove-schedule-consequence"');
    expect(markup).toContain('role="group" aria-label="Schedule management"');
  });

  it("builds a tenant-implicit schedule payload for each supported cadence", () => {
    expect(
      buildScheduledExportInput({
        scopeKind: "policy-domain",
        policyDomain: "Reports.Example.Invalid",
        unit: "week",
        interval: "2",
        atUtc: "07:30",
        anchorDate: "2026-08-24",
        weekday: "1",
        dayOfMonth: "",
      }),
    ).toEqual({
      scope: { kind: "policy-domain", policyDomain: "reports.example.invalid" },
      cadence: { unit: "week", interval: 2, atUtc: "07:30", weekday: 1 },
      anchorAt: "2026-08-24T07:30:00.000Z",
      enabled: true,
      emailChannelId: null,
    });
  });

  it("sends the chosen email delivery channel on schedule creation", async () => {
    const input = buildScheduledExportInput({
      scopeKind: "all-domains",
      unit: "day",
      interval: "1",
      atUtc: "07:30",
      anchorDate: "2026-08-24",
      emailChannelId: "weekly-summary",
    });
    let sent;
    await scheduledExportApiRequest(
      "/api/v1/scheduled-exports",
      { method: "POST", body: input },
      (_path, options) => {
        sent = JSON.parse(options.body);
        return Promise.resolve(successResponse({ schedule: schedule() }));
      },
    );

    expect(sent.emailChannelId).toBe("weekly-summary");
  });

  it("moves a schedule time without changing its reporting date or cadence shape", () => {
    expect(buildScheduledExportTimePatch(schedule(), "12:00")).toEqual({
      cadence: { unit: "day", interval: 1, atUtc: "12:00" },
      anchorAt: "2026-08-20T12:00:00.000Z",
    });
    expect(() => buildScheduledExportTimePatch(schedule(), "24:00")).toThrow("valid UTC time");
  });

  it.each([
    {
      policyDomain: "not a domain",
      interval: "1",
      message: "valid monitored domain",
    },
    {
      policyDomain: "reports.example.invalid",
      interval: "0",
      message: "at least 1",
    },
    {
      policyDomain: "reports.example.invalid",
      interval: "13",
      message: "not exceed 12",
    },
  ])("rejects an invalid creation draft", ({ policyDomain, interval, message }) => {
    expect(() =>
      buildScheduledExportInput({
        scopeKind: "policy-domain",
        policyDomain,
        unit: "week",
        interval,
        atUtc: "07:30",
        anchorDate: "2026-08-24",
        weekday: "1",
        dayOfMonth: "",
      }),
    ).toThrow(message);
  });

  it("sends schedule mutations as authenticated same-origin JSON without a tenant identifier", async () => {
    const calls = [];
    const request = (path, options) => {
      calls.push({ path, options });
      return Promise.resolve(successResponse({ schedule: schedule() }));
    };

    await scheduledExportApiRequest(
      "/api/v1/scheduled-exports",
      { method: "POST", body: { enabled: true } },
      request,
    );

    expect(calls).toEqual([
      {
        path: "/api/v1/scheduled-exports",
        options: {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify({ enabled: true }),
        },
      },
    ]);
    expect(calls[0].options.body).not.toContain("tenant");
  });

  it("rejects a collection containing a malformed schedule", async () => {
    const request = () =>
      Promise.resolve(
        globalThis.Response.json({
          apiVersion: "v1",
          status: "ok",
          data: {
            schedules: [schedule(), { ...schedule(), cadence: null }],
          },
        }),
      );

    await expect(loadScheduledExports(request)).rejects.toThrow(
      "The scheduled export response was invalid.",
    );
  });

  it.each([
    { unit: "week", interval: 1, atUtc: "07:00" },
    { unit: "month", interval: 1, atUtc: "07:00" },
    { unit: "quarter", interval: 1, atUtc: "07:00" },
  ])("rejects an incomplete or unsupported cadence: $unit", async (cadence) => {
    const request = () =>
      Promise.resolve(
        globalThis.Response.json({
          apiVersion: "v1",
          status: "ok",
          data: { schedules: [{ ...schedule(), cadence }] },
        }),
      );

    await expect(loadScheduledExports(request)).rejects.toThrow(
      "The scheduled export response was invalid.",
    );
  });

  it("follows schedule pages until the API cursor is exhausted", async () => {
    const paths = [];
    const request = (path) => {
      paths.push(path);
      return Promise.resolve(
        globalThis.Response.json({
          apiVersion: "v1",
          status: "ok",
          data:
            paths.length === 1
              ? { schedules: [schedule()], nextCursor: "cursor-1" }
              : {
                  schedules: [{ ...schedule(), scheduleId: "schedule-2" }],
                  nextCursor: null,
                },
        }),
      );
    };

    await expect(loadScheduledExports(request)).resolves.toEqual([
      schedule(),
      { ...schedule(), scheduleId: "schedule-2" },
    ]);
    expect(paths).toEqual([
      "/api/v1/scheduled-exports",
      "/api/v1/scheduled-exports?cursor=cursor-1",
    ]);
  });

  it("aggregates paged run and artifact history for one schedule", async () => {
    const paths = [];
    const request = (path) => {
      paths.push(path);
      return Promise.resolve(
        globalThis.Response.json({
          apiVersion: "v1",
          status: "ok",
          data:
            paths.length === 1
              ? {
                  schedule: schedule(),
                  runs: [{ periodKey: "period-1" }],
                  artifacts: [artifact("artifact-1")],
                  nextCursor: "cursor-2",
                }
              : {
                  schedule: schedule(),
                  runs: [{ periodKey: "period-2" }],
                  artifacts: [artifact("artifact-2")],
                  nextCursor: null,
                },
        }),
      );
    };

    await expect(loadScheduledExport("schedule-1", request)).resolves.toMatchObject({
      runs: [{ periodKey: "period-1" }, { periodKey: "period-2" }],
      artifacts: [artifact("artifact-1"), artifact("artifact-2")],
    });
    expect(paths).toEqual([
      "/api/v1/scheduled-exports/schedule-1",
      "/api/v1/scheduled-exports/schedule-1?cursor=cursor-2",
    ]);
  });

  it("rejects a repeated pagination cursor", async () => {
    const request = () =>
      Promise.resolve(
        globalThis.Response.json({
          apiVersion: "v1",
          status: "ok",
          data: { schedules: [schedule()], nextCursor: "cursor-loop" },
        }),
      );

    await expect(loadScheduledExports(request)).rejects.toThrow(
      "The scheduled export pagination cursor repeated.",
    );
  });
});

it("chooses, changes and clears an email delivery channel through the schedule console", async () => {
  const bundle = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
          import Page from './src/client/scheduled-exports.jsx';
          createRoot(document.getElementById('root')).render(<Page />);`,
      resolveDir: process.cwd(),
      loader: "jsx",
    },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    loader: { ".css": "empty" },
  });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const path = "/api/v1/scheduled-exports";
    const detailPath = `${path}/schedule-1`;
    const mutations = [];
    let saved = null;
    let channels = [
      { channelId: "weekly-summary", kind: "email", enabled: true },
      { channelId: "replacement", kind: "email", enabled: true },
      { channelId: "paused-email", kind: "email", enabled: false },
      { channelId: "webhook", kind: "webhook", enabled: true },
    ];
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== "http://fixture.invalid") return route.abort();
      const method = request.method();
      const endpoint = url.pathname;
      const reply = (data) => route.fulfill({ json: { status: "ok", data } });
      if (method === "GET" && endpoint === "/") {
        return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      }
      if (method === "GET" && endpoint === "/api/v1/alerts/channels") return reply({ channels });
      if (method === "GET" && endpoint === path) return reply({ schedules: saved ? [saved] : [] });
      if (method === "GET" && endpoint === detailPath) {
        return reply({ schedule: saved, runs: [], artifacts: [] });
      }
      if (
        (method === "POST" && endpoint === path) ||
        (method === "PATCH" && endpoint === detailPath)
      ) {
        const body = request.postDataJSON();
        mutations.push({ method, endpoint, body });
        saved = { ...(saved ?? schedule()), ...body };
        return reply({ schedule: saved });
      }
      return route.abort();
    });
    await page.goto("http://fixture.invalid/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });

    await page.getByRole("button", { name: "Create schedule" }).click();
    const creation = page.getByRole("form", { name: "Create schedule" });
    const initial = creation.getByRole("combobox", { name: "Email delivery channel" });
    await expectBrowser(initial.locator("option")).toHaveText([
      "No email delivery",
      "weekly-summary",
      "replacement",
    ]);
    await expectBrowser(initial).toHaveValue("");
    await initial.selectOption("weekly-summary");
    await creation.getByRole("button", { name: "Create schedule" }).click();
    await expectBrowser(page.getByText("Scheduled export created.")).toBeVisible();
    expect(mutations[0]).toMatchObject({
      method: "POST",
      endpoint: path,
      body: { emailChannelId: "weekly-summary" },
    });

    const selected = page.getByRole("region", { name: "Selected schedule" });
    const current = selected.getByRole("combobox", { name: "Email delivery channel" });
    const update = selected.getByRole("button", { name: "Update email delivery" });
    await expectBrowser(current).toHaveValue("weekly-summary");
    await current.selectOption("replacement");
    await update.click();
    await expectBrowser(page.getByText("Email delivery updated.")).toBeVisible();
    expect(mutations[1]).toEqual({
      method: "PATCH",
      endpoint: detailPath,
      body: { emailChannelId: "replacement" },
    });

    channels = channels.filter(({ enabled, kind }) => !enabled || kind !== "email");
    await page.getByRole("button", { name: "Refresh" }).click();
    await expectBrowser(selected.getByRole("link", { name: "Delivery channels" })).toHaveAttribute(
      "href",
      "/alerts?tab=channels",
    );
    await expectBrowser(current).toHaveValue("replacement");
    await expectBrowser(update).toBeDisabled();
    await current.selectOption("");
    await update.click();
    await expectBrowser(page.getByText("Email delivery updated.")).toBeVisible();
    expect(mutations[2]).toEqual({
      method: "PATCH",
      endpoint: detailPath,
      body: { emailChannelId: null },
    });
  } finally {
    await browser.close();
  }
}, 30_000);

function schedule() {
  return {
    scheduleId: "schedule-1",
    tenantId: "tenant-a",
    scope: { kind: "all-domains" },
    cadence: { unit: "day", interval: 1, atUtc: "07:00" },
    anchorAt: "2026-08-20T07:00:00.000Z",
    enabled: true,
    lastCompletedPeriodEnd: null,
    emailChannelId: null,
  };
}

function artifact(artifactId) {
  return {
    artifactId,
    scheduleId: "schedule-1",
    periodKey: "period-1",
    kind: "json",
    filename: `${artifactId}.json`,
    contentType: "application/json",
    byteLength: 2,
    createdAt: "2026-08-20T07:01:00.000Z",
  };
}

function successResponse(value) {
  const data = Array.isArray(value) ? { schedules: value } : value;
  return globalThis.Response.json({
    apiVersion: "v1",
    status: "ok",
    data,
  });
}

describe("scheduled exports v2 editor contract", () => {
  it("marks the selected-schedule editor and gives removal a dialog-owned consequence", () => {
    const markup = renderToStaticMarkup(
      createElement(SelectedScheduleActions, {
        schedule: schedule(),
        onUpdateTime: () => {},
        onToggle: () => {},
        onRemove: () => {},
      }),
    );

    expect(markup).toContain('data-v2-editor="scheduled-export"');
    expect(markup).toContain('aria-haspopup="dialog"');
  });
});
