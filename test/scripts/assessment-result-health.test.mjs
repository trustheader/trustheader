import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";
import {
  analyzeAssessmentResultHealth,
  buildAssessmentResultHealthSql,
  EXPECTED_CHECK_IDS,
} from "../../scripts/ops/assessment-result-health.mjs";
import { assessmentRegistry } from "../../src/assessment/index.ts";

describe("assessment result health gate", () => {
  it("keeps the operational expected-check list equal to the shipping registry", () => {
    expect(EXPECTED_CHECK_IDS).toEqual(
      assessmentRegistry.checks
        .map(({ id }) => id)
        .sort((left, right) => left.localeCompare(right)),
    );
  });

  it("reports every status separately and distinguishes unproven observations", () => {
    const rows = healthyRows(6);
    replace(rows, "spf-record", [
      row("spf-record", "pass", null, 1),
      row("spf-record", "fail", null, 1),
      row("spf-record", "warn", null, 1),
      row("spf-record", "info", null, 1),
      row("spf-record", "skipped", "A reason", 1),
      row("spf-record", null, null, 1),
    ]);

    const check = analyzeAssessmentResultHealth(rows).checks.find(
      ({ checkId }) => checkId === "spf-record",
    );
    expect(check).toEqual({
      checkId: "spf-record",
      distribution: { pass: 1, fail: 1, warn: 1, info: 1, skipped: 1, error: 0, absent: 1 },
      total: 6,
      unproven: 2,
      defect: null,
    });
  });

  it("signals checks that are all skipped, failed, absent, or otherwise unproven", () => {
    const rows = healthyRows(4);
    replace(rows, "spf-record", [row("spf-record", "skipped", "regressed", 4)]);
    replace(rows, "spf-address-space", [row("spf-address-space", "fail", null, 4)]);
    replace(rows, "spf-lookup-count", [row("spf-lookup-count", null, null, 4)]);
    replace(rows, "spf-policy-strength", [
      row("spf-policy-strength", "error", null, 2),
      row("spf-policy-strength", null, null, 2),
    ]);

    expect(
      analyzeAssessmentResultHealth(rows).defects.map(({ checkId, defect }) => ({
        checkId,
        defect,
      })),
    ).toEqual([
      { checkId: "spf-address-space", defect: "all-failed" },
      { checkId: "spf-lookup-count", defect: "all-absent" },
      { checkId: "spf-policy-strength", defect: "all-unproven" },
      { checkId: "spf-record", defect: "all-skipped" },
    ]);
  });

  it("accepts BIMI absence as a real info result and the explicit legitimate skips", () => {
    const rows = healthyRows(3);
    replace(rows, "bimi-record-logo", [
      row("bimi-record-logo", "info", "BIMI is optional and no assertion is published.", 3),
    ]);
    replace(rows, "bimi-certificate", [
      row(
        "bimi-certificate",
        "skipped",
        "Certificate inspection cannot run without an evidence location.",
        3,
      ),
    ]);
    replace(rows, "tls-dane", [
      row(
        "tls-dane",
        "skipped",
        "TLSA lookup for mx.example.invalid was not assessable. Live certificate matching cannot be performed from this runtime.",
        3,
      ),
    ]);
    replace(rows, "mx-null", [
      row(
        "mx-null",
        "skipped",
        "Report-volume evidence is required before parked-domain posture can be assessed.",
        3,
      ),
    ]);

    expect(analyzeAssessmentResultHealth(rows).defects).toEqual([]);
  });

  it("does not let a small absent population turn a legitimate skip into a defect", () => {
    const rows = healthyRows(4);
    replace(rows, "mx-null", [
      row(
        "mx-null",
        "skipped",
        "Report-volume evidence is required before parked-domain posture can be assessed.",
        3,
      ),
      row("mx-null", null, null, 1),
    ]);

    expect(analyzeAssessmentResultHealth(rows).defects).toEqual([]);
  });

  it("exits non-zero for a deliberate mixed fail-and-absent regression", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "assessment-result-health-"));
    const input = path.join(directory, "d1.json");
    const rows = healthyRows(3);
    replace(rows, "spf-record", [
      row("spf-record", "fail", "deliberate regression", 2),
      row("spf-record", null, null, 1),
    ]);
    await writeFile(input, JSON.stringify([{ results: rows }]), "utf8");

    const result = spawnSync(
      process.execPath,
      ["scripts/ops/assessment-result-health.mjs", "--input", input],
      { cwd: process.cwd(), encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("spf-record");
    expect(result.stdout).toContain("fail=2");
    expect(result.stdout).toContain("absent=1");
    expect(result.stdout).toContain("defect=all-failed");
  });

  it("does not turn an empty deployed window into a pass", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "assessment-result-health-empty-"));
    const input = path.join(directory, "d1.json");
    await writeFile(input, JSON.stringify([{ results: [] }]), "utf8");

    const result = spawnSync(
      process.execPath,
      ["scripts/ops/assessment-result-health.mjs", "--input", input],
      { cwd: process.cwd(), encoding: "utf8" },
    );
    expect(result.status).toBe(2);
    expect(result.stdout).toContain("observations=0");
  });

  it("generates a bounded active-domain trailing-window query", () => {
    const sql = buildAssessmentResultHealthSql(17);
    expect(sql).toContain("domain.is_active = 1");
    expect(sql).toContain("recency <= 17");
    expect(sql).toContain("run.finished_at IS NOT NULL");
    expect(sql).toContain("CROSS JOIN recent_run");
  });
});

function healthyRows(count) {
  return EXPECTED_CHECK_IDS.map((checkId) => row(checkId, "pass", null, count));
}

function replace(rows, checkId, replacements) {
  const index = rows.findIndex((candidate) => candidate.check_id === checkId);
  rows.splice(index, 1, ...replacements);
}

function row(checkId, status, detail, count) {
  return { check_id: checkId, status, detail, observation_count: count };
}
