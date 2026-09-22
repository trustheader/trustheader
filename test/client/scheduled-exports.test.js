import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  artifactFormatLabel,
  buildScheduledExportInput,
  buildScheduledExportTimePatch,
  createScheduledExportsRequestCoordinator,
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

  it("marks an older overlapping refresh response as stale", async () => {
    const first = deferred();
    const second = deferred();
    const coordinator = createScheduledExportsRequestCoordinator(
      sequentialRequest(first.promise, second.promise),
    );

    const firstRefresh = coordinator.refresh();
    const secondRefresh = coordinator.refresh();
    second.resolve(successResponse([{ ...schedule(), scheduleId: "new" }]));
    expect(await secondRefresh).toMatchObject({
      current: true,
      schedules: [{ scheduleId: "new" }],
    });
    first.resolve(successResponse([{ ...schedule(), scheduleId: "old" }]));
    await expect(firstRefresh).resolves.toEqual({ current: false });
  });

  it("marks a detail response as stale after a refresh starts", async () => {
    const detail = deferred();
    const refresh = deferred();
    const coordinator = createScheduledExportsRequestCoordinator(
      sequentialRequest(detail.promise, refresh.promise),
    );

    const detailRequest = coordinator.detail("schedule-1");
    const refreshRequest = coordinator.refresh();
    refresh.resolve(successResponse([]));
    await expect(refreshRequest).resolves.toEqual({
      current: true,
      schedules: [],
    });
    detail.resolve(successResponse({ schedule: schedule(), runs: [], artifacts: [] }));
    await expect(detailRequest).resolves.toEqual({ current: false });
  });
});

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

function sequentialRequest(...responses) {
  let index = 0;
  return () => responses[index++];
}

function deferred() {
  let resolve;
  const promise = new Promise((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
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
