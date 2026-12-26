import { expect, it } from "vitest";

import { migratedStatements } from "../../support/migrated-database";
import { measureRolloutEvidenceReads } from "./evidence-read-benchmark.mjs";

it("bounds rollout evidence reads across domains with mixed retention", async () => {
  const { assessments, availabilityQueries } = await measureRolloutEvidenceReads(
    migratedStatements(),
  );
  expect(
    Object.fromEntries(
      assessments.map(({ policyDomain, observationWindow }) => [
        policyDomain,
        observationWindow.evidenceAvailability,
      ]),
    ),
  ).toEqual({
    "empty.example.invalid": "available",
    "excluded.example.invalid": "never-received",
    "expired.example.invalid": "retention-expired",
    "mixed.example.invalid": "available",
    "tls-only.example.invalid": "never-received",
    "unreceived.example.invalid": "never-received",
    "zero-record-detail.example.invalid": "available",
  });
  expect(availabilityQueries).toHaveLength(1);
  const [availability] = availabilityQueries;
  expect(
    availability.rows_read,
    "rollout availability should not count retained detail",
  ).toBeLessThanOrEqual(4_000);
  expect(availability.plan.join("\n")).toMatch(
    /SEARCH .*dmarc_row_by_tenant_report \(tenant_id=\? AND report_id=\?\)/u,
  );
  expect(availability.plan.join("\n")).not.toContain("LEFT-JOIN");
}, 30_000);
