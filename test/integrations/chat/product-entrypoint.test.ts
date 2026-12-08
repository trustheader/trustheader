import { describe, expect, it, vi } from "vitest";
import type { PendingChangeService } from "../../../src/features/pending-changes";
import { createD1ChatProductCapabilities } from "../../../src/integrations/chat/product-entrypoint";
import { chatResultText } from "../../../src/integrations/chat/responses";
import { databaseThrough, sqliteTenantDatabase } from "./sqlite";

const firstTime = new Date("2026-09-03T10:00:00.000Z");

describe("chat product entrypoint capability", () => {
  it("returns only the latest assessment for an active tenant-owned domain", async () => {
    const sqlite = productDatabase();
    try {
      const product = createD1ChatProductCapabilities({
        database: sqliteTenantDatabase(sqlite),
        tenantId: "tenant-a",
      });

      await expect(
        product.queryPosture({
          tenantId: "tenant-a",
          policyDomain: "EXAMPLE.INVALID.",
          actor: "operator@example.invalid",
        }),
      ).resolves.toEqual({
        status: "ok",
        detail: {
          kind: "posture",
          policyDomain: "example.invalid",
          score: 92,
          grade: "A",
          outcome: "complete",
          finishedAt: "2026-09-03T09:00:00.000Z",
        },
      });
      await expect(
        product.queryPosture({
          tenantId: "tenant-b",
          policyDomain: "example.invalid",
          actor: "operator@example.invalid",
        }),
      ).resolves.toEqual({ status: "not-found" });
      await expect(
        product.queryPosture({
          tenantId: "tenant-a",
          policyDomain: "inactive.example.invalid",
          actor: "operator@example.invalid",
        }),
      ).resolves.toEqual({ status: "not-found" });
    } finally {
      sqlite.close();
    }
  });

  it("shows the latest scored posture and separately discloses a newer failed attempt", async () => {
    const sqlite = productDatabase();
    try {
      sqlite.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('tenant-a', 'failed-only.invalid', '2026-09-03', 'mailto', 'posture-test-a', 1);
        INSERT INTO assessment_run
          (tenant_id, domain, started_at, finished_at, score, grade, outcome)
        VALUES
          ('tenant-a', 'example.invalid', '2026-09-04T08:00:00.000Z', '2026-09-04T09:00:00.000Z', NULL, NULL, 'partial'),
          ('tenant-a', 'example.invalid', '2026-09-05T08:00:00.000Z', '2026-09-05T09:00:00.000Z', NULL, NULL, 'failed'),
          ('tenant-a', 'failed-only.invalid', '2026-09-05T08:00:00.000Z', '2026-09-05T09:00:00.000Z', NULL, NULL, 'failed'),
          ('tenant-b', 'example.invalid', '2026-09-06T08:00:00.000Z', '2026-09-06T09:00:00.000Z', 100, 'A', 'complete');
      `);
      const product = createD1ChatProductCapabilities({
        database: sqliteTenantDatabase(sqlite),
        tenantId: "tenant-a",
      });
      const request = {
        tenantId: "tenant-a",
        policyDomain: "example.invalid",
        actor: "operator@example.invalid",
      };
      const result = await product.queryPosture(request);
      expect(result).toMatchObject({
        status: "ok",
        detail: {
          score: 92,
          grade: "A",
          latestAttemptFailedAt: "2026-09-05T09:00:00.000Z",
        },
      });
      const rendered = chatResultText(
        { kind: "query-posture", policyDomain: request.policyDomain },
        result,
      );
      expect(rendered).toContain("92/100");
      expect(rendered).toContain("Latest attempt failed");
      expect(
        await product.queryPosture({ ...request, policyDomain: "failed-only.invalid" }),
      ).toMatchObject({
        status: "ok",
        detail: {
          score: null,
          grade: null,
          outcome: "failed",
          latestAttemptFailedAt: "2026-09-05T09:00:00.000Z",
        },
      });
    } finally {
      sqlite.close();
    }
  });

  it("preserves the first acknowledgement actor and time under idempotent replay", async () => {
    const sqlite = productDatabase();
    try {
      const times = [firstTime, new Date("2026-09-03T11:00:00.000Z")];
      const product = createD1ChatProductCapabilities({
        database: sqliteTenantDatabase(sqlite),
        tenantId: "tenant-a",
        now: () => times.shift() ?? firstTime,
      });

      await expect(
        product.acknowledgeAlert({
          tenantId: "tenant-a",
          alertId: "2001",
          actor: "first@example.invalid",
        }),
      ).resolves.toEqual({
        status: "ok",
        detail: {
          kind: "alert-acknowledgement",
          alertId: "2001",
          acknowledgedAt: firstTime.toISOString(),
          acknowledgedBy: "first@example.invalid",
          firstAcknowledgement: true,
        },
      });
      await expect(
        product.acknowledgeAlert({
          tenantId: "tenant-a",
          alertId: "2001",
          actor: "second@example.invalid",
        }),
      ).resolves.toEqual({
        status: "ok",
        detail: {
          kind: "alert-acknowledgement",
          alertId: "2001",
          acknowledgedAt: firstTime.toISOString(),
          acknowledgedBy: "first@example.invalid",
          firstAcknowledgement: false,
        },
      });
      await expect(
        product.acknowledgeAlert({
          tenantId: "tenant-a",
          alertId: "2002",
          actor: "first@example.invalid",
        }),
      ).resolves.toEqual({ status: "not-found" });
      await expect(
        product.acknowledgeAlert({
          tenantId: "tenant-b",
          alertId: "2001",
          actor: "first@example.invalid",
        }),
      ).resolves.toEqual({ status: "not-found" });
    } finally {
      sqlite.close();
    }
  });

  it("delegates pending decisions only inside the fixed tenant", async () => {
    const sqlite = productDatabase();
    const approve = vi.fn<PendingChangeService["approve"]>(async (tenantId, id, actor) =>
      pendingChange(tenantId, id, actor),
    );
    const decline = vi.fn<PendingChangeService["decline"]>(async (tenantId, id, actor) =>
      pendingChange(tenantId, id, actor),
    );
    const product = createD1ChatProductCapabilities({
      database: sqliteTenantDatabase(sqlite),
      tenantId: "tenant-a",
      pendingChanges: { approve, decline },
    });

    await expect(
      product.decidePendingChange({
        tenantId: "tenant-a",
        changeId: "01K3C000000000000000000001",
        decision: "approve",
        actor: "operator@example.invalid",
      }),
    ).resolves.toEqual({
      status: "ok",
      detail: {
        kind: "pending-change-decision",
        changeId: "01K3C000000000000000000001",
        decision: "approve",
      },
    });
    await expect(
      product.decidePendingChange({
        tenantId: "tenant-b",
        changeId: "01K3C000000000000000000001",
        decision: "decline",
        actor: "operator@example.invalid",
      }),
    ).resolves.toEqual({ status: "not-found" });
    expect(approve).toHaveBeenCalledOnce();
    expect(decline).not.toHaveBeenCalled();
    sqlite.close();
  });
});

function productDatabase() {
  const sqlite = databaseThrough("0068_alert_event_acknowledgement.sql");
  sqlite.exec(`
    INSERT INTO tenant (tenant_id, name, created_at) VALUES
      ('tenant-a', 'Tenant A', '2026-09-03T00:00:00.000Z'),
      ('tenant-b', 'Tenant B', '2026-09-03T00:00:00.000Z');
    INSERT INTO monitored_domain
      (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
    VALUES
      ('tenant-a', 'example.invalid', '2026-09-03T00:00:00.000Z', 'mailto', 'token-a', 1),
      ('tenant-a', 'inactive.example.invalid', '2026-09-03T00:00:00.000Z', 'mailto', 'token-b', 0),
      ('tenant-b', 'example.invalid', '2026-09-03T00:00:00.000Z', 'mailto', 'token-c', 1);
    INSERT INTO assessment_run
      (id, tenant_id, domain, started_at, finished_at, score, grade, kind, outcome)
    VALUES
      (1001, 'tenant-a', 'example.invalid', '2026-09-02T08:00:00.000Z', '2026-09-02T09:00:00.000Z', 70, 'C', 'scheduled', 'partial'),
      (1002, 'tenant-a', 'example.invalid', '2026-09-03T08:00:00.000Z', '2026-09-03T09:00:00.000Z', 92, 'A', 'scheduled', 'complete'),
      (1003, 'tenant-a', 'inactive.example.invalid', '2026-09-03T08:00:00.000Z', '2026-09-03T09:00:00.000Z', 90, 'A', 'scheduled', 'complete'),
      (1004, 'tenant-b', 'example.invalid', '2026-09-03T08:00:00.000Z', '2026-09-03T09:00:00.000Z', 10, 'F', 'scheduled', 'complete');
    INSERT INTO alert_rule
      (id, tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
    VALUES
      (1101, 'tenant-a', 'test-a', '{}', 1, '2026-09-03T00:00:00.000Z', '2026-09-03T00:00:00.000Z'),
      (1102, 'tenant-b', 'test-b', '{}', 1, '2026-09-03T00:00:00.000Z', '2026-09-03T00:00:00.000Z');
    INSERT INTO alert_event
      (id, tenant_id, alert_rule_id, domain, event_type, severity, created_at)
    VALUES
      (2001, 'tenant-a', 1101, 'example.invalid', 'test', 'warn', '2026-09-03T00:00:00.000Z'),
      (2002, 'tenant-b', 1102, 'example.invalid', 'test', 'warn', '2026-09-03T00:00:00.000Z');
  `);
  return sqlite;
}

function pendingChange(tenantId: string, id: string, actor: string) {
  return {
    id,
    tenantId,
    policyDomain: "example.invalid",
    recordKey: "record-test",
    recordKind: "external-authorization" as const,
    recordName: "record.example.invalid",
    recordType: "TXT",
    currentValues: ["current"],
    proposedValues: ["proposed"],
    evidence: {
      previousObservedAt: "2026-09-02T00:00:00.000Z",
      currentObservedAt: "2026-09-03T00:00:00.000Z",
      heuristic: "managed-record-drift" as const,
    },
    state: "approved" as const,
    detectedAt: "2026-09-03T00:00:00.000Z",
    expiresAt: "2026-09-10T00:00:00.000Z",
    decidedAt: "2026-09-03T10:00:00.000Z",
    decidedBy: actor,
    appliedAt: null,
    verifiedAt: null,
    failureDetail: null,
    workflowId: "workflow-test",
  };
}
