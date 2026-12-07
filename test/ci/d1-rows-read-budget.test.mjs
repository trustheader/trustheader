import { describe, expect, it } from "vitest";

import {
  D1_ROWS_READ_BUDGET_STATUS,
  evaluateRowsReadBudget,
} from "../../scripts/ci/d1-rows-read-budget.mjs";
import {
  diagnosticsScopeSql,
  measuredCount,
  measuredScope,
  operationMeasurement,
} from "../../scripts/ci/measure-d1-rows-read.mjs";

describe("D1 rows-read budget", () => {
  it("marks its values calibrated after same-harness D1 measurement", () => {
    expect(D1_ROWS_READ_BUDGET_STATUS).toBe("calibrated");
  });

  it("enforces every measured hot operation independently", () => {
    expect(
      evaluateRowsReadBudget([
        {
          operation: "app.assessment.selector-pass-rate",
          queries: [{ name: "assessment.selector-pass-rate", meta: { rows_read: 282 } }],
        },
        {
          operation: "app.assessment.selector-snapshot-history",
          queries: [{ name: "assessment.selector-snapshot-history", meta: { rows_read: 69_430 } }],
        },
        {
          operation: "app.diagnostics.totals-30d",
          queries: [{ name: "diagnostics.totals", meta: { rows_read: 4_395 } }],
        },
        {
          operation: "scheduled-export.latest-findings",
          queries: [{ name: "exports.latest-findings", meta: { rows_read: 29_554 } }],
        },
      ]),
    ).toHaveLength(4);
  });

  it("accepts an indexed hot-path measurement within its per-operation budget", () => {
    expect(
      evaluateRowsReadBudget(
        [
          {
            operation: "app.assessment.selector-pass-rate",
            queries: [{ name: "assessment.selector-pass-rate", meta: { rows_read: 42 } }],
          },
        ],
        { "app.assessment.selector-pass-rate": 500 },
      ),
    ).toEqual([
      {
        budget: 500,
        operation: "app.assessment.selector-pass-rate",
        rowsRead: 42,
      },
    ]);
  });

  it("rejects a run that omits any budgeted operation", () => {
    expect(() =>
      evaluateRowsReadBudget(
        [
          {
            operation: "app.diagnostics.totals-30d",
            queries: [{ name: "diagnostics.totals", meta: { rows_read: 4_395 } }],
          },
        ],
        {
          "app.diagnostics.totals-30d": 6_000,
          "scheduled-export.latest-findings": 35_000,
        },
      ),
    ).toThrow(/scheduled-export\.latest-findings/u);
  });

  it("rejects a deliberately introduced scan even when its query returns no extra surface data", () => {
    expect(() =>
      evaluateRowsReadBudget(
        [
          {
            operation: "app.assessment.selector-pass-rate",
            queries: [{ name: "assessment.selector-pass-rate", meta: { rows_read: 501 } }],
          },
        ],
        { "app.assessment.selector-pass-rate": 500 },
      ),
    ).toThrow(/app\.assessment\.selector-pass-rate.*501.*500/u);
  });

  it("rejects empty results, zero reads, and missing metadata in operation measurements", () => {
    expect(
      diagnosticsScopeSql({
        previousFrom: "2026-07-24T00:00:00.000Z",
        to: "2026-09-22T00:00:00.000Z",
      }),
    ).toContain(
      "received_at >= '2026-07-24T00:00:00.000Z' AND received_at < '2026-09-22T00:00:00.000Z'",
    );
    expect(() => measuredCount({ success: true, results: [{ n: 0 }], meta: {} }, "scope")).toThrow(
      "measured metadata",
    );
    expect(
      measuredScope(
        { success: true, results: [{ tenant_id: "t" }], meta: { rows_read: 9 } },
        "scope",
      ),
    ).toEqual({ tenant_id: "t" });
    expect(() =>
      operationMeasurement({
        operation: "app.assessment.selector-pass-rate",
        name: "assessment.selector-pass-rate",
        population: "empty",
        result: { success: true, results: [], meta: { rows_read: 0 } },
      }),
    ).toThrow("populated measurement");
    expect(() =>
      operationMeasurement({
        operation: "app.assessment.selector-pass-rate",
        name: "assessment.selector-pass-rate",
        population: "populated",
        result: { success: true, results: [], meta: { rows_read: 10 } },
      }),
    ).toThrow("zero rows");
    expect(() =>
      operationMeasurement({
        operation: "app.assessment.selector-pass-rate",
        name: "assessment.selector-pass-rate",
        population: "populated",
        result: { success: true, results: [{ id: 1 }], meta: { rows_read: 0 } },
      }),
    ).toThrow("zero reads");
    expect(
      operationMeasurement({
        operation: "scheduled-export.latest-findings",
        name: "exports.latest-findings",
        population: "populated",
        result: { success: true, results: [{ finding: "retained" }], meta: { rows_read: 14 } },
      }),
    ).toMatchObject({
      operation: "scheduled-export.latest-findings",
      population: "populated",
      queries: [{ meta: { rows_read: 14 } }],
    });
  });
});
