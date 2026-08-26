import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createD1HostedSpfService,
  HostedSpfPublicationError,
} from "../../../src/features/hosted-spf/service";

const FIRST_OPERATION = "01J6Y2R7N9Q4B8C3D5F6G7H8JK";
const SECOND_OPERATION = "01J6Y2R7N9Q4B8C3D5F6G7H8KM";

describe("D1 hosted SPF service", () => {
  let sqlite;

  beforeEach(() => {
    sqlite = new DatabaseSync(":memory:");
    sqlite.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
    sqlite.exec(readFileSync("migrations/0049_hosted_spf_state.sql", "utf8"));
    sqlite.exec(`
      INSERT INTO tenant (tenant_id, name, created_at)
      VALUES ('tenant-a', 'Tenant A', '2026-08-26T00:00:00.000Z');
      INSERT INTO monitored_domain
        (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
      VALUES
        ('tenant-a', 'example.invalid', '2026-08-26T00:00:00.000Z', 'central', 'token', 1);
    `);
  });

  afterEach(() => sqlite.close());

  it("reserves, publishes an exact value to a server-derived target, and reuses its operation", async () => {
    const applyExactValue = vi
      .fn()
      .mockResolvedValueOnce({ status: "verified" })
      .mockResolvedValueOnce({ status: "already-verified" });
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: exactPublisher(applyExactValue),
    });

    const first = await service.publish(publishInput(FIRST_OPERATION));
    const retry = await service.publish(publishInput(FIRST_OPERATION));

    expect(first.status).toBe("active");
    expect(retry.activeRevisionId).toBe(FIRST_OPERATION);
    expect(first.targetName).toMatch(/^h-[0-9a-f]{24}\._spf\.reports\.example\.invalid$/u);
    expect(applyExactValue).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        operationId: FIRST_OPERATION,
        tenantId: "tenant-a",
        name: first.targetName,
        type: "TXT",
        expectedCurrent: [],
        proposed: ["v=spf1 ip4:8.8.8.0/24 -all"],
      }),
    );
    expect(applyExactValue).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        operationId: FIRST_OPERATION,
        name: first.targetName,
        expectedCurrent: ["v=spf1 ip4:8.8.8.0/24 -all"],
      }),
    );
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM hosted_spf_revision").get().count).toBe(1);
  });

  it("preserves the active revision when exact-current publication rejects stale state", async () => {
    const applyExactValue = vi
      .fn()
      .mockResolvedValueOnce({ status: "verified" })
      .mockResolvedValueOnce({ status: "stale-current" });
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: exactPublisher(applyExactValue),
    });
    await service.publish(publishInput(FIRST_OPERATION));

    await expect(
      service.publish(publishInput(SECOND_OPERATION, ["1.1.1.0/24"])),
    ).rejects.toMatchObject({ code: "stale-current" });

    const view = await service.load("tenant-a", "example.invalid");
    expect(view).toMatchObject({
      status: "failed",
      failureCode: "stale-current",
      activeRevisionId: FIRST_OPERATION,
      txtValue: "v=spf1 ip4:8.8.8.0/24 -all",
    });
    expect(applyExactValue).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedCurrent: ["v=spf1 ip4:8.8.8.0/24 -all"] }),
    );
  });

  it("does not activate when the post-apply DNS read-back is not exact", async () => {
    const applyExactValue = vi.fn().mockResolvedValue({ status: "verified" });
    const readBack = vi
      .fn()
      .mockResolvedValue({ status: "verified", values: ["v=spf1 ip4:1.1.1.0/24 -all"] });
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: { applyExactValue, readBack },
    });

    await expect(service.publish(publishInput(FIRST_OPERATION))).rejects.toMatchObject({
      code: "read-back-mismatch",
    });

    await expect(service.load("tenant-a", "example.invalid")).resolves.toMatchObject({
      status: "failed",
      failureCode: "read-back-mismatch",
      activeRevisionId: null,
    });
    expect(readBack).toHaveBeenCalledOnce();
  });

  it("rejects conflicting reuse before a second DNS publication", async () => {
    const applyExactValue = vi.fn().mockResolvedValue({ status: "verified" });
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: exactPublisher(applyExactValue),
    });
    await service.publish(publishInput(FIRST_OPERATION));

    await expect(service.publish(publishInput(FIRST_OPERATION, ["1.1.1.0/24"]))).rejects.toEqual(
      new HostedSpfPublicationError("conflicting-operation-reuse"),
    );
    expect(applyExactValue).toHaveBeenCalledTimes(1);
  });

  it("refuses to reuse a persisted target outside the configured reporting zone", async () => {
    const firstPublisher = vi.fn().mockResolvedValue({ status: "verified" });
    await createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: exactPublisher(firstPublisher),
    }).publish(publishInput(FIRST_OPERATION));
    const movedPublisher = vi.fn();
    const movedService = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "other.example.invalid",
      publisher: { applyExactValue: movedPublisher },
    });

    await expect(movedService.publish(publishInput(SECOND_OPERATION))).rejects.toMatchObject({
      code: "target-boundary",
    });
    expect(movedPublisher).not.toHaveBeenCalled();
  });

  it("stages the active record for a fixed 30-day portability window", async () => {
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: exactPublisher(vi.fn().mockResolvedValue({ status: "verified" })),
    });
    await service.publish(publishInput(FIRST_OPERATION));

    await expect(
      service.stageExit(
        "tenant-a",
        "example.invalid",
        "operator@example.invalid",
        new Date("2026-08-26T00:00:00.000Z"),
      ),
    ).resolves.toEqual({
      portableRecord: "v=spf1 ip4:8.8.8.0/24 -all",
      cleanupAfter: "2026-09-25T00:00:00.000Z",
    });
    expect(
      sqlite
        .prepare("SELECT action, outcome, actor FROM hosted_spf_change WHERE action = 'freeze'")
        .get(),
    ).toEqual({ action: "freeze", outcome: "accepted", actor: "operator@example.invalid" });
    expect(
      sqlite.prepare("SELECT status FROM hosted_spf_target WHERE tenant_id = 'tenant-a'").get(),
    ).toEqual({ status: "active" });
  });
});

function publishInput(operationId, sourceCidrs = ["8.8.8.0/24"]) {
  return {
    tenantId: "tenant-a",
    policyDomain: "example.invalid",
    operationId,
    sourceCidrs,
    parentSpfRecords: ["v=spf1 -all"],
    graphNodes: [{ domain: "example.invalid", records: ["v=spf1 -all"] }],
    actor: "operator@example.invalid",
  };
}

function exactPublisher(applyExactValue) {
  return {
    applyExactValue,
    readBack: vi.fn().mockResolvedValue({
      status: "verified",
      values: ["v=spf1 ip4:8.8.8.0/24 -all"],
    }),
  };
}

function d1(sqlite) {
  return {
    prepare(sql) {
      return statement(sqlite, sql, []);
    },
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const item of statements) results.push(await item.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function statement(sqlite, sql, params) {
  return {
    bind(...next) {
      return statement(sqlite, sql, next);
    },
    async first() {
      return sqlite.prepare(sql).get(...params) ?? null;
    },
    async run() {
      const result = sqlite.prepare(sql).run(...params);
      return { success: true, meta: { changes: result.changes } };
    },
  };
}
