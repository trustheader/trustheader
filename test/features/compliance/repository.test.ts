import { describe, expect, it } from "vitest";

import { createD1ComplianceEvidenceRepository } from "../../../src/features/compliance/repository";

describe("compliance evidence repository", () => {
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

    expect(query).toContain("candidate.started_at <= ?");
    expect(query).toContain("candidate.finished_at <= ?");
    expect(query).toContain("ORDER BY candidate.started_at DESC, candidate.id DESC");
    expect(bindings).toEqual([
      "tenant-for-test",
      "2026-08-24T19:30:00.000Z",
      "2026-08-24T19:30:00.000Z",
    ]);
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
    check_id: "dmarc-policy",
    status: "pass",
    severity: "warn",
    observed: "Synthetic evidence present.",
    expected: "Synthetic expected state.",
    detail: null,
    ...overrides,
  };
}
