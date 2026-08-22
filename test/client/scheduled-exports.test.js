import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  createScheduledExportsRequestCoordinator,
  loadScheduledExport,
  loadScheduledExports,
  ScheduledExportsGuidance,
} from "../../src/client/scheduled-exports.jsx";

describe("scheduled export client contract", () => {
  it("explains the available controls without presenting schedule creation as available", () => {
    const markup = renderToStaticMarkup(createElement(ScheduledExportsGuidance));

    expect(markup).toContain("What this page can do");
    expect(markup).toContain("Selecting a schedule only changes which completed files are shown");
    expect(markup).toContain("Refresh reloads the list");
    expect(markup).toContain("cannot create, pause, or change a schedule on this page");
    expect(markup).toContain('aria-controls="scheduled-exports-guidance-content"');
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
