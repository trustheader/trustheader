import { describe, expect, it } from "vitest";

import {
  D1_ROWS_READ_BUDGET_STATUS,
  D1_ROWS_READ_BUDGETS,
  evaluateRowsReadBudget,
} from "../../scripts/ci/d1-rows-read-budget.mjs";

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
        budget: D1_ROWS_READ_BUDGETS["app.assessment.selector-pass-rate"],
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
});
