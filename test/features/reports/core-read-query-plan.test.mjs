import { expect, it } from "vitest";

import { migratedStatements } from "../../support/migrated-database";
import { measureCoreReads } from "./core-read-benchmark.mjs";

it("bounds evidence and skips unused aggregate reads over retained DMARC history", async () => {
  const reads = await measureCoreReads(migratedStatements());
  expect(reads.availability.value).toBe("available");
  expect(reads.expired.value).toBe("retention-expired");
  expect(reads.emptyReport.value).toBe("available");
  expect(reads.neverReceived.value).toBe("never-received");
  const [availability] = reads.availability.queries;
  expect(
    availability.rows_read,
    "availability should stop at the first retained detail",
  ).toBeLessThanOrEqual(4);
  expect(availability.plan.join("\n")).toMatch(
    /SEARCH .*dmarc_row_by_tenant_report \(tenant_id=\? AND report_id=\?\)/u,
  );

  // All-history totals still need the detail, but the override history must be
  // looked up once for the tenant, not probed again for every detail row.
  for (const read of [reads.volume, reads.inventory, reads.entities]) {
    const [query] = read.queries;
    expect(query.plan.join("\n")).toMatch(
      /SEARCH (?:override|report_authenticity_override).*\(tenant_id=\?\)/u,
    );
    expect(query.plan.join("\n")).not.toContain("CORRELATED SCALAR SUBQUERY");
  }
  const origins = { authenticallyIncluded: 6588, operatorIncluded: 6552, unassessed: 6588 };
  expect(reads.volume.value.rows[0]).toMatchObject({
    sourceIp: "192.0.2.8",
    totalMessages: 19728,
    authenticityOrigins: origins,
  });
  expect(reads.filteredAvailability.value).toBe("available");
  expect(reads.filteredAvailability.queries[0].rows_read).toBeLessThanOrEqual(8);
  expect(reads.filteredVolume.value.rows[0]).toMatchObject({
    sourceIp: "192.0.2.8",
    totalMessages: 288,
  });
  expect(reads.filteredVolume.queries[0].rows_read).toBeLessThan(reads.volume.queries[0].rows_read);
  expect(reads.filteredVolume.queries[0].plan.join("\n")).not.toContain("SCAN report");
  expect(reads.filteredAlignment.value).toHaveLength(25);
  expect(reads.filteredAlignment.queries[0].plan.join("\n")).not.toContain("SCAN report");
  expect(reads.filteredAlignment.queries[0].plan.join("\n")).not.toContain("SCAN dmarc_row");
  expect(reads.inventory.value.sources[0]).toMatchObject({
    ip: "192.0.2.8",
    messageCount: 19728,
    authenticityOrigins: origins,
  });
  expect(
    reads.entities.value.entities.find(({ key }) => key === "address:192.0.2.8"),
  ).toMatchObject({ messageCount: 19728, authenticityOrigins: origins });

  expect(reads.emptyFailures.value).toEqual([]);
  expect(
    reads.emptyFailures.queries[0].rows_read,
    "empty failure list should not read aggregate history",
  ).toBeLessThanOrEqual(2);
  expect(
    reads.failureWithoutSource.value.map(({ aggregateCorrelation }) => aggregateCorrelation.state),
  ).toEqual(["not-found"]);
  expect(
    reads.failureWithoutSource.queries[0].rows_read,
    "a page with no source should not read aggregate history",
  ).toBeLessThanOrEqual(10);
  expect(reads.failures.queries[0].plan.join("\n")).toMatch(
    /SEARCH .*dmarc_row_by_tenant_report \(tenant_id=\? AND report_id=\?\)/u,
  );
  expect(reads.failures.value.map(({ id }) => id)).toEqual([2002, 2001]);
  expect(reads.failures.value[1].aggregateCorrelation).toEqual({
    state: "matched",
    reportId: 1459,
    sourceIp: "192.0.2.8",
    messageCount: 36,
  });
  expect(reads.failureDetail.value).toEqual(reads.failures.value[1]);
}, 30_000);

it("bounds repeated failure source correlations by the distinct page keys", async () => {
  const { failurePreview, repeatedFailures } = await measureCoreReads(migratedStatements(), {
    repeatedFailures: true,
  });
  const page = repeatedFailures.value;
  const matched = { state: "matched", reportId: 1459, sourceIp: "192.0.2.8", messageCount: 36 };
  const missing = {
    state: "not-found",
    detail: "No aggregate report matched this source and domain.",
  };
  expect(page.map(({ id, aggregateCorrelation }) => ({ id, aggregateCorrelation }))).toEqual(
    Array.from({ length: 100 }, (_, index) => ({
      id: 3100 - index,
      // Neither the same-tenant neighbour domain nor the foreign tenant can supply the missing IP.
      aggregateCorrelation: index % 4 === 2 ? matched : missing,
    })),
  );
  expect(failurePreview.value).toEqual(page.slice(0, 4));
  const previewCost = failurePreview.queries[0].rows_read;
  const pageCost = repeatedFailures.queries[0].rows_read;
  expect(previewCost).toBeGreaterThan(0);
  // Both pages ask for the same non-null correlation keys. Only the page itself
  // should account for extra reads, not another walk through aggregate history.
  expect(
    pageCost - previewCost,
    "repeated failure keys should not repeat history reads",
  ).toBeLessThanOrEqual(2_000);
}, 30_000);
