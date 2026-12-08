import { describe, expect, it } from "vitest";

import { buildComplianceEvidencePack } from "../../../src/features/compliance/evidence";
import { createD1ComplianceEvidenceRepository } from "../../../src/features/compliance/repository";
import { databaseThrough, sqliteTenantDatabase } from "../../integrations/chat/sqlite";

describe("compliance evidence repository", () => {
  it("keeps scored evidence and reports a failed latest attempt as of the chosen time", async () => {
    const sqlite = databaseThrough("0004_coordination.sql");
    try {
      sqlite.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES
          ('default', 'example.invalid', '2026-08-01', 'mailto', 'evidence-test-a', 1),
          ('default', 'failed-only.invalid', '2026-08-01', 'mailto', 'evidence-test-b', 1);
        INSERT INTO assessment_run
          (id, tenant_id, domain, started_at, finished_at, score, grade, outcome)
        VALUES
          (1, 'default', 'example.invalid', '2026-08-20T09:00:00.000Z', '2026-08-20T09:01:00.000Z', 0, 'F', NULL),
          (2, 'default', 'example.invalid', '2026-08-21T09:00:00.000Z', '2026-08-21T09:01:00.000Z', NULL, NULL, 'partial'),
          (3, 'default', 'example.invalid', '2026-08-22T09:00:00.000Z', '2026-08-22T09:01:00.000Z', NULL, NULL, 'failed'),
          (4, 'default', 'failed-only.invalid', '2026-08-23T09:00:00.000Z', '2026-08-23T09:01:00.000Z', NULL, NULL, 'failed'),
          (5, 'default', 'example.invalid', '2026-08-24T09:00:00.000Z', '2026-08-24T09:01:00.000Z', 95, 'A', 'complete');
        INSERT INTO assessment_finding
          (tenant_id, assessment_run_id, check_id, status, severity)
        VALUES ('default', 1, 'dmarc-policy', 'fail', 'critical');
      `);
      const repository = createD1ComplianceEvidenceRepository(sqliteTenantDatabase(sqlite));
      const at = new Date("2026-08-24T09:00:30.000Z");
      const pack = buildComplianceEvidencePack(await repository.load("default", at), at);
      expect(pack.mappings[0]?.domains).toEqual([
        expect.objectContaining({
          policyDomain: "example.invalid",
          assessmentRunId: 1,
          evidenceStatus: "fail",
          latestAttemptFailedAt: "2026-08-22T09:01:00.000Z",
        }),
        expect.objectContaining({
          policyDomain: "failed-only.invalid",
          assessmentRunId: null,
          evidenceStatus: "skipped",
          latestAttemptFailedAt: "2026-08-23T09:01:00.000Z",
        }),
      ]);
      const after = new Date("2026-08-24T09:02:00.000Z");
      const recovered = buildComplianceEvidencePack(await repository.load("default", after), after);
      expect(recovered.mappings[0]?.domains[0]).toMatchObject({ assessmentRunId: 5 });
      expect(recovered.mappings[0]?.domains[0]).not.toHaveProperty("latestAttemptFailedAt");
    } finally {
      sqlite.close();
    }
  });

  it("selects the latest completed assessment no later than the chosen point", async () => {
    let query = "";
    let bindings: readonly unknown[] = [];
    const database = {
      prepare(sql: string) {
        query = sql;
        return {
          bind(...values: unknown[]) {
            bindings = values;
            return this;
          },
          async all() {
            return {
              results: [
                row({ check_id: "dmarc-policy", status: "pass" }),
                row({
                  check_id: "hygiene-bulk-sender",
                  status: "skipped",
                  observed: null,
                  detail: "Receiver evidence unavailable.",
                }),
              ],
            };
          },
          async first() {
            return null;
          },
          async run() {},
        };
      },
    };

    const snapshot = await createD1ComplianceEvidenceRepository(database).load(
      "tenant-for-test",
      new Date("2026-08-24T19:30:00.000Z"),
    );

    expect(query).toContain("candidate.started_at <= point.at");
    expect(query).toContain("candidate.finished_at <= point.at");
    expect(query).toContain("ORDER BY candidate.started_at DESC, candidate.id DESC");
    expect(bindings).toEqual(["tenant-for-test", "2026-08-24T19:30:00.000Z"]);
    expect(snapshot).toEqual({
      domains: [
        {
          policyDomain: "example.invalid",
          assessment: expect.objectContaining({
            runId: 41,
            findings: [
              expect.objectContaining({
                checkId: "dmarc-policy",
                status: "pass",
              }),
              expect.objectContaining({
                checkId: "hygiene-bulk-sender",
                status: "skipped",
              }),
            ],
          }),
        },
      ],
    });
  });

  it("rejects a row from another tenant instead of exporting it", async () => {
    const database = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async all() {
            return { results: [row({ tenant_id: "another-tenant" })] };
          },
          async first() {
            return null;
          },
          async run() {},
        };
      },
    };

    await expect(
      createD1ComplianceEvidenceRepository(database).load(
        "tenant-for-test",
        new Date("2026-08-24T19:30:00.000Z"),
      ),
    ).rejects.toThrow("crossed its tenant boundary");
  });
});

function row(overrides: Record<string, unknown> = {}) {
  return {
    tenant_id: "tenant-for-test",
    domain: "example.invalid",
    run_id: 41,
    started_at: "2026-08-24T18:00:00.000Z",
    finished_at: "2026-08-24T18:01:00.000Z",
    score: 72,
    grade: "C",
    outcome: "complete",
    latest_attempt_failed_at: null,
    check_id: "dmarc-policy",
    status: "pass",
    severity: "warn",
    observed: "Synthetic evidence present.",
    expected: "Synthetic expected state.",
    detail: null,
    ...overrides,
  };
}
