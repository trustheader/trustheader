import { describe, expect, it } from "vitest";

import { resolveInboundSignalMonitoredDomains } from "../../src/workers/processor";

describe("wave 48 inbound signal monitored domains", () => {
  it("uses only active domains returned from the requested tenant scope", async () => {
    const queries: Array<{ sql: string; values: unknown[] }> = [];
    const rowsByTenant = {
      "tenant-a": [
        monitoredDomain("tenant-a", "active-a.invalid", 1),
        monitoredDomain("tenant-a", "inactive-a.invalid", 0),
      ],
      "tenant-b": [monitoredDomain("tenant-b", "active-b.invalid", 1)],
    } as const;
    const database = {
      prepare(sql: string) {
        return {
          bind(...values: unknown[]) {
            queries.push({ sql, values });
            const tenantId = values[0];
            return {
              all: async () => ({
                results:
                  typeof tenantId === "string"
                    ? (rowsByTenant[tenantId as keyof typeof rowsByTenant] ?? [])
                    : [],
              }),
            };
          },
        };
      },
    };

    await expect(
      resolveInboundSignalMonitoredDomains(database as never, "tenant-a"),
    ).resolves.toEqual(["active-a.invalid"]);
    await expect(
      resolveInboundSignalMonitoredDomains(database as never, "tenant-b"),
    ).resolves.toEqual(["active-b.invalid"]);

    expect(queries).toHaveLength(2);
    expect(queries.map(({ values }) => values[0])).toEqual(["tenant-a", "tenant-b"]);
    expect(queries.every(({ sql }) => sql.includes("WHERE tenant_id = ?"))).toBe(true);
  });
});

function monitoredDomain(tenantId: string, domain: string, isActive: 0 | 1) {
  return {
    tenant_id: tenantId,
    domain,
    added_at: "2026-09-07T10:00:00.000Z",
    report_expectation_started_at: "2026-09-07T10:00:00.000Z",
    ingest_mode: "central",
    report_token: "synthetic-token",
    is_active: isActive,
    intentionally_non_sending: null,
  };
}
