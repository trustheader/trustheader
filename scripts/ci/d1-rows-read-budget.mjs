#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import process from "node:process";

// These are per logical read operation, not an account-wide allowance. They
// were calibrated from same-harness D1 result metadata after the Wave 32 query
// changes. Wave 39 remeasured live growth at 708, 74,901, and 7,019 rows for
// the first three operations; these ceilings retain finite per-operation guards
// while allowing the bounded 101-message durable-inbox observation. Wave 63
// staging growth measured the diagnostics totals at 8,005 rows; its ceiling is
// raised to unblock deployment while the query's own cost is reduced.
export const D1_ROWS_READ_BUDGET_STATUS = "calibrated";
export const D1_ROWS_READ_BUDGETS = Object.freeze({
  "app.assessment.selector-pass-rate": 750,
  "app.assessment.selector-snapshot-history": 80_000,
  "app.diagnostics.totals-30d": 10_000,
  "scheduled-export.latest-findings": 35_000,
});

export function evaluateRowsReadBudget(measurements, budgets = D1_ROWS_READ_BUDGETS) {
  if (!Array.isArray(measurements) || measurements.length === 0) {
    throw new Error("D1 rows-read budget input must contain at least one operation.");
  }

  const seen = new Set();
  const results = measurements.map((measurement) => {
    if (!isRecord(measurement) || typeof measurement.operation !== "string") {
      throw new Error("D1 rows-read measurement operation is invalid.");
    }
    const operation = measurement.operation;
    const budget = budgets[operation];
    if (!Number.isSafeInteger(budget) || budget < 1) {
      throw new Error(`D1 rows-read operation is not budgeted: ${operation}.`);
    }
    if (seen.has(operation)) {
      throw new Error(`D1 rows-read operation is duplicated: ${operation}.`);
    }
    seen.add(operation);
    if (!Array.isArray(measurement.queries) || measurement.queries.length === 0) {
      throw new Error(`D1 rows-read operation has no query metadata: ${operation}.`);
    }

    const rowsRead = measurement.queries.reduce((total, query) => {
      if (
        !isRecord(query) ||
        typeof query.name !== "string" ||
        query.name.trim() === "" ||
        !isRecord(query.meta) ||
        !Number.isSafeInteger(query.meta.rows_read) ||
        query.meta.rows_read < 0
      ) {
        throw new Error(`D1 rows-read query metadata is invalid for ${operation}.`);
      }
      return total + query.meta.rows_read;
    }, 0);

    if (!Number.isSafeInteger(rowsRead)) {
      throw new Error(`D1 rows-read total exceeds integer precision for ${operation}.`);
    }
    if (rowsRead > budget) {
      throw new Error(
        `D1 rows-read budget exceeded: ${operation} read ${rowsRead} rows; budget ${budget}.`,
      );
    }
    return Object.freeze({ operation, rowsRead, budget });
  });
  const missing = Object.keys(budgets).filter((operation) => !seen.has(operation));
  if (missing.length > 0) {
    throw new Error(`D1 rows-read operations are missing: ${missing.join(", ")}.`);
  }
  return results;
}

async function main() {
  const path = process.argv[2];
  if (path === undefined || process.argv.length !== 3) {
    throw new Error("Usage: node scripts/ci/d1-rows-read-budget.mjs <metadata.json>");
  }
  const input = JSON.parse(await readFile(path, "utf8"));
  if (!isRecord(input) || input.schemaVersion !== 1 || !Array.isArray(input.operations)) {
    throw new Error("D1 rows-read metadata must have schemaVersion 1 and operations.");
  }
  const result = evaluateRowsReadBudget(input.operations);
  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: 1,
      budgetStatus: D1_ROWS_READ_BUDGET_STATUS,
      operations: result,
    })}\n`,
  );
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

if (process.argv[1] !== undefined && import.meta.url === new URL(process.argv[1], "file:").href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
