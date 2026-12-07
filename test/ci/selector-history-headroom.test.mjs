import { describe, expect, it } from "vitest";
import {
  bindSelectorHistoryScope,
  inspectSelectorSchema,
  measuredQuery,
  projectSelectorHeadroom,
  requireSelectorHistoryConsistency,
  selectorCurrentMeasurement,
  selectorGrowthSlope,
} from "../../scripts/ci/selector-history-headroom.mjs";

const input = {
  rowsRead: 77_255,
  snapshots: 100,
  rowsPerSnapshot: 100,
  snapshotsPerDay: 9,
  now: "2026-09-08T00:00:00.000Z",
};

describe("selector history advance warning", () => {
  it("projects conservative snapshot headroom from the greatest observed growth slope", () => {
    expect(
      selectorGrowthSlope([
        { snapshots: 1, rowsRead: 10 },
        { snapshots: 11, rowsRead: 510 },
        { snapshots: 21, rowsRead: 1510 },
      ]),
    ).toBe(100);
    expect(projectSelectorHeadroom(input)).toMatchObject({
      remainingReads: 2745,
      remainingSnapshots: 27,
      projectedCeilingAt: "2026-09-11T00:00:00.000Z",
      state: "approaching-ceiling",
    });
  });

  it("does not fabricate a date from absent growth or a quiet population", () => {
    expect(projectSelectorHeadroom({ ...input, rowsPerSnapshot: 0 })).toMatchObject({
      remainingSnapshots: null,
      projectedCeilingAt: null,
    });
    expect(projectSelectorHeadroom({ ...input, snapshotsPerDay: 0 }).projectedCeilingAt).toBeNull();
    expect(projectSelectorHeadroom({ ...input, rowsRead: 81_000 })).toMatchObject({
      remainingReads: 0,
      remainingSnapshots: 0,
      projectedCeilingAt: input.now,
    });
  });

  it("rejects invalid measurement and warns before the deployment ceiling", () => {
    expect(() => projectSelectorHeadroom({ ...input, rowsRead: -1 })).toThrow();
    expect(projectSelectorHeadroom({ ...input, rowsRead: 71_999 }).state).toBe("within-headroom");
    expect(projectSelectorHeadroom({ ...input, rowsRead: 72_000 }).state).toBe(
      "approaching-ceiling",
    );
  });
});

describe("selector measurement provenance and scope", () => {
  it("inspects schema completeness and rejects partial or malformed schema results", () => {
    expect(inspectSelectorSchema([{ name: "_cf_KV", type: "table" }])).toMatchObject({
      applicationTableCount: 0,
      projectionPresent: false,
      driftDetectorPresent: false,
    });
    expect(() => inspectSelectorSchema([{ name: "domain_dns_snapshot", type: "table" }])).toThrow(
      "partially initialized",
    );
    expect(() => inspectSelectorSchema([{ name: "domain_dns_snapshot", type: "index" }])).toThrow(
      "malformed",
    );
    expect(() => measuredQuery({ success: true, results: [] }, "test")).toThrow(
      "measured metadata",
    );
  });

  it("refuses headroom claims when the authoritative projection has drift", () => {
    expect(requireSelectorHistoryConsistency([])).toEqual({ missing: 0, unexpected: 0 });
    expect(() => requireSelectorHistoryConsistency([{ drift_kind: "missing", n: 1 }])).toThrow();
    expect(() => requireSelectorHistoryConsistency([{ drift_kind: "unexpected", n: 1 }])).toThrow();
    expect(() => requireSelectorHistoryConsistency([{ drift_kind: "unknown", n: 0 }])).toThrow();
  });

  it("keeps an absent projection unmeasured while retaining the fallback marker", () => {
    expect(selectorCurrentMeasurement(null)).toMatchObject({
      rowsRead: null,
      measurement: "legacy-fallback",
      state: "unmeasured",
      projectionPresent: false,
    });
    expect(selectorCurrentMeasurement(500)).toMatchObject({
      rowsRead: 500,
      measurement: "integrity-unverified",
      state: "unproven",
    });
    expect(selectorCurrentMeasurement(500, true)).toMatchObject({
      rowsRead: 500,
      measurement: "current",
      state: "within-headroom",
      projectionPresent: true,
    });
  });

  it("binds only the exact tenant-then-domain contract and rejects reordered or extra parameters", () => {
    const sql = "SELECT * FROM history WHERE history.tenant_id = ? AND history.domain = ?";
    expect(bindSelectorHistoryScope(sql, "tenant'a", "scope.invalid")).toBe(
      "SELECT * FROM history WHERE history.tenant_id = 'tenant''a' AND history.domain = 'scope.invalid'",
    );
    for (const invalid of [
      `${sql} AND other = ?`,
      sql.replace("history.tenant_id", "history.domain"),
      sql.replace("history.domain", "history.tenant_id"),
      sql.replace("?", "'fixed'"),
    ])
      expect(() => bindSelectorHistoryScope(invalid, "tenant-a", "scope.invalid")).toThrow();
  });
});
