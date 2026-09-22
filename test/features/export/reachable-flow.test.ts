import { describe, expect, it, vi } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import { handleAppRequest } from "../../../src/workers/app";

const reportRow = {
  id: 41,
  tenant_id: "default",
  report_type: "dmarc-aggregate",
  reporter_org: "Example reporter",
  reporter_email: "reports@example.invalid",
  external_report_id: "report-41",
  policy_domain: "example.invalid",
  period_start: 1_787_011_200,
  period_end: 1_787_097_600,
  r2_key: "default/reports/41",
  schema_generation: "rfc9990",
  received_at: "2026-08-18T03:00:00.000Z",
  record_count: 4,
} as const;

function database(captures: { sql: string; values: unknown[] }[]): TenantDatabase {
  return {
    prepare(sql) {
      const capture = { sql, values: [] as unknown[] };
      captures.push(capture);
      const statement = {
        bind(...values: unknown[]) {
          capture.values = values;
          return statement;
        },
        first(): Promise<unknown> {
          return Promise.resolve(null);
        },
        all(): Promise<{ results: unknown[] }> {
          return Promise.resolve({
            results: sql.includes("FROM export_schedule") ? [] : [reportRow],
          });
        },
        run(): Promise<unknown> {
          return Promise.resolve({});
        },
      };
      return statement;
    },
  };
}

describe("reachable export flow", () => {
  it("streams a tenant-scoped D1 export through the mounted app API route", async () => {
    const captures: { sql: string; values: unknown[] }[] = [];
    const verifyToken = vi.fn(() => Promise.resolve({ sub: "user-1" }));
    const response = await handleAppRequest(
      new Request(
        "https://dashboard.example.invalid/api/v1/export?resource=reports&format=json&policyDomain=example.invalid&limit=1",
        {
          headers: {
            "cf-access-jwt-assertion": "synthetic-access-token",
          },
        },
      ),
      {
        ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
        ACCESS_POLICY_AUD: "a".repeat(32),
        DB: database(captures),
        AUTHENTICATED_API_RATE_LIMITER: {
          getByName: () => ({
            admit: () => Promise.resolve({ admitted: true, retryAfterSeconds: 0 }),
          }),
        },
      },
      { verifyToken },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([
      {
        id: reportRow.id,
        report_type: reportRow.report_type,
        reporter_org: reportRow.reporter_org,
        reporter_email: reportRow.reporter_email,
        external_report_id: reportRow.external_report_id,
        policy_domain: reportRow.policy_domain,
        period_start: reportRow.period_start,
        period_end: reportRow.period_end,
        r2_key: reportRow.r2_key,
        schema_generation: reportRow.schema_generation,
        received_at: reportRow.received_at,
        record_count: reportRow.record_count,
      },
    ]);
    expect(verifyToken).toHaveBeenCalledTimes(2);
    expect(captures).toHaveLength(1);
    expect(captures[0]?.sql).toContain("WHERE r.tenant_id = ?");
    expect(captures[0]?.values).toEqual(["default", "example.invalid", 1]);
  });

  it("lists durable scheduled exports through the mounted app API route", async () => {
    const captures: { sql: string; values: unknown[] }[] = [];
    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/scheduled-exports", {
        headers: {
          "cf-access-jwt-assertion": "synthetic-access-token",
        },
      }),
      {
        ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
        ACCESS_POLICY_AUD: "a".repeat(32),
        DB: database(captures),
        ARCHIVE: {} as R2Bucket,
        AUTHENTICATED_API_RATE_LIMITER: {
          getByName: () => ({
            admit: () => Promise.resolve({ admitted: true, retryAfterSeconds: 0 }),
          }),
        },
      },
      { verifyToken: () => Promise.resolve({ sub: "user-1" }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: { schedules: [], nextCursor: null },
    });
    const scheduleQuery = captures.find(({ sql }) => sql.includes("FROM export_schedule"));
    expect(scheduleQuery?.sql).toContain("LIMIT ?2");
    expect(scheduleQuery?.values).toEqual(["default", 51]);
  });
});
