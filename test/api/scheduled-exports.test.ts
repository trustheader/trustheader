import { describe, expect, it, vi } from "vitest";

import {
  handleScheduledExportsRequest,
  type ScheduledExportsApiStore,
} from "../../src/api/scheduled-exports";
import type {
  ExportArtifactCursor,
  ExportPageRequest,
  ExportRun,
  ExportRunCursor,
  ExportSchedule,
  StoredExportArtifact,
} from "../../src/features/exports/types";

const schedules = [schedule("schedule-1"), schedule("schedule-2")];
const runs = [run("2026-08-03T00:00:00.000Z"), run("2026-08-02T00:00:00.000Z")];
const artifacts = [
  artifact("artifact-2", "2026-08-03T00:01:00.000Z"),
  artifact("artifact-1", "2026-08-02T00:01:00.000Z"),
];

describe("scheduled export API pagination", () => {
  it("pages schedules with an opaque cursor and bounded store query", async () => {
    const listSchedules = vi.fn((_tenantId: string, page?: ExportPageRequest<string>) =>
      Promise.resolve(page?.after === undefined ? schedules : [schedules[1]]),
    );
    const store = apiStore({ listSchedules });

    const first = await handleScheduledExportsRequest(
      request("/api/v1/scheduled-exports?limit=1"),
      dependencies(store),
    );
    const firstBody = await first.json();
    if (
      !isRecord(firstBody) ||
      !isRecord(firstBody.data) ||
      typeof firstBody.data.nextCursor !== "string"
    ) {
      throw new Error("first schedule page was invalid");
    }
    expect(firstBody.data.schedules).toEqual([schedules[0]]);
    expect(firstBody.data.nextCursor).toEqual(expect.any(String));
    expect(listSchedules).toHaveBeenCalledWith("tenant-a", {
      limit: 2,
    });

    const second = await handleScheduledExportsRequest(
      request(
        `/api/v1/scheduled-exports?limit=1&cursor=${encodeURIComponent(firstBody.data.nextCursor)}`,
      ),
      dependencies(store),
    );
    await expect(second.json()).resolves.toMatchObject({
      data: { schedules: [schedules[1]], nextCursor: null },
    });
    expect(listSchedules).toHaveBeenLastCalledWith("tenant-a", {
      limit: 2,
      after: "schedule-1",
    });
  });

  it("pages run and artifact history together without re-querying exhausted lists", async () => {
    const listRuns = vi.fn(
      (_tenantId: string, _scheduleId: string, page?: ExportPageRequest<ExportRunCursor>) =>
        Promise.resolve(page?.after === undefined ? runs : [runs[1]]),
    );
    const list = vi.fn(
      (
        _tenantId: string,
        _scheduleId: string,
        _periodKey: string | undefined,
        page?: ExportPageRequest<ExportArtifactCursor>,
      ) => Promise.resolve(page?.after === undefined ? artifacts : [artifacts[1]]),
    );
    const store = apiStore({ listRuns, list });

    const first = await handleScheduledExportsRequest(
      request("/api/v1/scheduled-exports/schedule-1?limit=1"),
      dependencies(store),
    );
    const firstBody = await first.json();
    if (
      !isRecord(firstBody) ||
      !isRecord(firstBody.data) ||
      typeof firstBody.data.nextCursor !== "string"
    ) {
      throw new Error("first detail page was invalid");
    }
    expect(firstBody.data).toMatchObject({
      schedule: schedules[0],
      runs: [runs[0]],
      artifacts: [artifacts[0]],
    });

    const second = await handleScheduledExportsRequest(
      request(
        `/api/v1/scheduled-exports/schedule-1?limit=1&cursor=${encodeURIComponent(firstBody.data.nextCursor)}`,
      ),
      dependencies(store),
    );
    await expect(second.json()).resolves.toMatchObject({
      data: {
        schedule: schedules[0],
        runs: [runs[1]],
        artifacts: [artifacts[1]],
        nextCursor: null,
      },
    });
    const firstRun = runs[0];
    const firstArtifact = artifacts[0];
    if (firstRun === undefined || firstArtifact === undefined) {
      throw new Error("pagination fixtures are incomplete");
    }
    expect(listRuns).toHaveBeenLastCalledWith("tenant-a", "schedule-1", {
      limit: 2,
      after: {
        periodEnd: firstRun.periodEnd,
        periodKey: firstRun.periodKey,
      },
    });
    expect(list).toHaveBeenLastCalledWith("tenant-a", "schedule-1", undefined, {
      limit: 2,
      after: {
        createdAt: firstArtifact.createdAt,
        artifactId: firstArtifact.artifactId,
      },
    });
  });
});

describe("scheduled export API creation", () => {
  it("accepts a selected format and reports an unsupported format without creating a schedule", async () => {
    const createSchedule = vi.fn((_tenantId: string, input: ExportSchedule) =>
      Promise.resolve(input),
    );
    const store = apiStore({ createSchedule });
    const create = (outputFormat: string) => {
      const source = request("/api/v1/scheduled-exports");
      const body = JSON.stringify({
        scope: { kind: "all-domains" },
        cadence: { unit: "day", interval: 1, atUtc: "00:00" },
        anchorAt: "2026-08-01T00:00:00.000Z",
        outputFormat,
      });
      const headers = new Headers(source.headers);
      headers.set("content-type", "application/json");
      // A synthetic Request does not supply the incoming HTTP body's framing.
      headers.set("content-length", String(new TextEncoder().encode(body).byteLength));
      return handleScheduledExportsRequest(
        new Request(source.url, { method: "POST", headers, body }),
        { ...dependencies(store), id: () => "schedule-3" },
      );
    };

    const invalid = await create("spreadsheet");
    expect(invalid.status).toBe(400);
    await expect(invalid.json()).resolves.toMatchObject({
      error: { detail: { outputFormat: "Choose an available format." } },
    });
    expect(createSchedule).not.toHaveBeenCalled();

    const created = await create("json");
    expect(created.status).toBe(201);
    await expect(created.json()).resolves.toMatchObject({
      data: { schedule: { scheduleId: "schedule-3", outputFormat: "json" } },
    });
  });
});

describe("scheduled export API updates", () => {
  it("rebases the completed boundary when moving an existing schedule time", async () => {
    const current: ExportSchedule = {
      ...schedule("schedule-1"),
      cadence: { unit: "day", interval: 1, atUtc: "03:17" },
      anchorAt: "2026-08-22T03:17:00.000Z",
      lastCompletedPeriodEnd: "2026-08-26T03:17:00.000Z",
    };
    const replaceSchedule = vi.fn((_tenantId: string, replacement: ExportSchedule) =>
      Promise.resolve(replacement),
    );
    const store = apiStore({
      listSchedules: () => Promise.resolve([current]),
      getSchedule: () => Promise.resolve(current),
      replaceSchedule,
    });

    const body = JSON.stringify({
      cadence: { unit: "day", interval: 1, atUtc: "12:00" },
      anchorAt: "2026-08-22T12:00:00.000Z",
    });
    const response = await handleScheduledExportsRequest(
      new Request("https://dashboard.example.invalid/api/v1/scheduled-exports/schedule-1", {
        method: "PATCH",
        headers: {
          "cf-access-jwt-assertion": "synthetic-access-token",
          "content-type": "application/json",
          "content-length": String(body.length),
        },
        body,
      }),
      dependencies(store),
    );

    expect(response.status).toBe(200);
    expect(replaceSchedule).toHaveBeenCalledWith("tenant-a", {
      ...current,
      cadence: { unit: "day", interval: 1, atUtc: "12:00" },
      anchorAt: "2026-08-22T12:00:00.000Z",
      lastCompletedPeriodEnd: "2026-08-26T12:00:00.000Z",
    });
  });
});

function dependencies(exports: ScheduledExportsApiStore) {
  return {
    accessEnvironment: {
      ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
    },
    accessVerification: {
      verifyToken: () => Promise.resolve({ sub: "user-1" }),
    },
    tenantId: "tenant-a",
    exports,
  };
}

function request(path: string): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
  });
}

function apiStore(overrides: Record<string, unknown>): ScheduledExportsApiStore {
  return {
    listSchedules: () => Promise.resolve(schedules),
    getSchedule: () => Promise.resolve(schedules[0]),
    createSchedule: () => Promise.resolve(schedules[0]),
    replaceSchedule: () => Promise.resolve(schedules[0]),
    removeSchedule: () => Promise.resolve(true),
    listRuns: () => Promise.resolve(runs),
    list: () => Promise.resolve(artifacts),
    get: () => Promise.resolve(null),
    ...overrides,
  } as unknown as ScheduledExportsApiStore;
}

function schedule(scheduleId: string): ExportSchedule {
  return {
    scheduleId,
    tenantId: "tenant-a",
    scope: { kind: "all-domains" },
    cadence: { unit: "day", interval: 1, atUtc: "00:00" },
    anchorAt: "2026-08-01T00:00:00.000Z",
    enabled: true,
    lastCompletedPeriodEnd: null,
    emailChannelId: null,
  };
}

function run(periodEnd: string): ExportRun {
  const periodStart = "2026-08-01T00:00:00.000Z";
  return {
    tenantId: "tenant-a",
    scheduleId: "schedule-1",
    periodKey: `${periodStart}/${periodEnd}`,
    periodStart,
    periodEnd,
    state: "completed",
    claimedAt: "2026-08-01T00:01:00.000Z",
    completedAt: periodEnd,
    failedAt: null,
    failureDetail: null,
  };
}

function artifact(artifactId: string, createdAt: string): StoredExportArtifact {
  return {
    artifactId,
    tenantId: "tenant-a",
    scheduleId: "schedule-1",
    periodKey: "period-1",
    kind: "json",
    filename: `${artifactId}.json`,
    contentType: "application/json",
    byteLength: 2,
    createdAt,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
