import { describe, expect, it } from "vitest";
import {
  diagnosticsScopeSql,
  firstRemoteResult,
  measuredCount,
  measuredScope,
  operationMeasurement,
} from "../../scripts/ci/measure-d1-rows-read.mjs";
import {
  emptyPopulationUnmeasuredResult,
  initializationUnmeasuredResult,
  inspectSelectorSchema,
  measuredQuery,
} from "../../scripts/ci/selector-history-headroom.mjs";

const measuredEmpty = { success: true, results: [], meta: { rows_read: 0 } };

describe("staging recreate empty-database gates", () => {
  it("distinguishes an empty application schema from a usable schema", () => {
    const emptySchema = inspectSelectorSchema([{ name: "_cf_KV", type: "table" }]);
    expect(initializationUnmeasuredResult("2026-09-21T00:00:00.000Z", emptySchema)).toEqual({
      schemaVersion: 1,
      measuredAt: "2026-09-21T00:00:00.000Z",
      state: "initialization-unmeasured",
      applicationTableCount: 0,
      projectionPresent: false,
    });

    expect(() => inspectSelectorSchema([{ name: "domain_dns_snapshot", type: "table" }])).toThrow(
      "partially initialized",
    );
    expect(() => inspectSelectorSchema([{ name: "domain_dns_snapshot", type: "index" }])).toThrow(
      "malformed",
    );
  });

  it("records an empty selector population only after both source counts are zero", () => {
    const schema = inspectSelectorSchema([
      { name: "domain_dns_snapshot", type: "table" },
      { name: "domain_dns_snapshot_record", type: "table" },
    ]);
    expect(
      emptyPopulationUnmeasuredResult("2026-09-21T00:00:00.000Z", schema, {
        snapshot: 0,
        report: 0,
      }),
    ).toEqual({
      schemaVersion: 1,
      measuredAt: "2026-09-21T00:00:00.000Z",
      state: "empty-population-unmeasured",
      projectionPresent: false,
      selectorPopulation: { snapshot: 0, report: 0 },
    });
    expect(() =>
      emptyPopulationUnmeasuredResult("now", schema, { snapshot: 1, report: 0 }),
    ).toThrow();
  });
});

describe("staging recreate rows-read gates", () => {
  it("selects the diagnostics population from the measured window only", () => {
    expect(
      diagnosticsScopeSql({
        previousFrom: "2026-07-24T00:00:00.000Z",
        to: "2026-09-22T00:00:00.000Z",
      }),
    ).toContain(
      "received_at >= '2026-07-24T00:00:00.000Z' AND received_at < '2026-09-22T00:00:00.000Z'",
    );
  });

  it("unwraps exactly one Wrangler D1 result before measuring metadata", () => {
    expect(firstRemoteResult([measuredEmpty], "scope query")).toBe(measuredEmpty);
    expect(() => firstRemoteResult([], "scope query")).toThrow("exactly one D1 result");
    expect(() => firstRemoteResult([measuredEmpty, measuredEmpty], "scope query")).toThrow(
      "exactly one D1 result",
    );
  });

  it("labels a measured empty operation without inventing rows", () => {
    expect(
      operationMeasurement({
        operation: "app.assessment.selector-pass-rate",
        name: "assessment.selector-pass-rate",
        population: "empty",
        result: measuredEmpty,
      }),
    ).toEqual({
      operation: "app.assessment.selector-pass-rate",
      population: "empty",
      queries: [{ name: "assessment.selector-pass-rate", meta: { rows_read: 0 } }],
    });
    expect(() =>
      operationMeasurement({
        operation: "app.assessment.selector-pass-rate",
        name: "assessment.selector-pass-rate",
        population: "empty",
        result: { ...measuredEmpty, results: [{ id: 1 }] },
      }),
    ).toThrow("returned rows");
    expect(() => measuredQuery({ success: true, results: [] }, "test")).toThrow(
      "measured metadata",
    );
  });

  it("fails missing metadata and keeps populated measurements strict", () => {
    expect(() => measuredCount({ success: true, results: [{ n: 0 }], meta: {} }, "scope")).toThrow(
      "measured metadata",
    );
    expect(
      measuredScope(
        { success: true, results: [{ tenant_id: "t" }], meta: { rows_read: 9 } },
        "scope",
      ),
    ).toEqual({
      tenant_id: "t",
    });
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
