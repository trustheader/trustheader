import type { SQLInputValue } from "node:sqlite";
import { expect, it } from "vitest";

import { createD1InboundAlertObservationProvider } from "../../../src/alerting/evaluators/inbound";
import type { TenantDatabase } from "../../../src/data/tenant";
import { migratedDatabase } from "../../support/migrated-database";

it.each([
  { scope: "one domain", domain: "source.invalid" },
  { scope: "every domain", domain: null },
])("reads signals and their alert history through indexes for $scope", async ({ domain }) => {
  const db = migratedDatabase();
  const plan: string[] = [];
  const sortedReads: string[] = [];
  const binding = {
    prepare(sql: string) {
      return {
        bind(...values: SQLInputValue[]) {
          return {
            all: async () => {
              const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values);
              const steps = new Map(rows.map((row) => [row.id, String(row.detail)]));
              for (const row of rows) {
                plan.push(String(row.detail));
                // A sort inside a read's co-routine would sort every row that matched.
                const within = steps.get(row.parent) ?? "";
                if (within.startsWith("CO-ROUTINE") && String(row.detail).includes("TEMP B-TREE"))
                  sortedReads.push(within);
              }
              return { results: [] };
            },
          };
        },
      };
    },
  } as unknown as TenantDatabase;

  await createD1InboundAlertObservationProvider(binding).listSignals?.(
    "tenant-a",
    domain,
    "self-spoof",
    { ruleId: 1, eventType: "inbound-spoof-observed", now: new Date("2026-03-02T09:00:00.000Z") },
  );
  db.close();

  expect(sortedReads).toEqual([]);
  // Both reads of the signals, the latest and the catch-up, seek an index that holds their order.
  const signalReads = plan.filter((step) =>
    /\b(?:SCAN|SEARCH) (?:inbound_signal|signal)\b/u.test(step),
  );
  const columns =
    domain === null
      ? "tenant_id=? AND kind=?"
      : "tenant_id=? AND kind=? AND subject_correspondent_domain=?";
  expect(signalReads).toEqual(
    expect.arrayContaining([
      expect.stringContaining(`(${columns})`),
      expect.stringContaining(`(${columns} AND observed_at>?)`),
    ]),
  );
  // Nothing walks a whole table. The only scans are of each read's own result, at most 50 rows.
  expect(plan.filter((step) => /^SCAN (?!latest\b|caught_up\b)/u.test(step))).toEqual([]);
  const historyReads = plan.filter((step) => /\braised\b/u.test(step));
  expect(historyReads.length).toBeGreaterThan(0);
  for (const step of historyReads) {
    expect(step).toContain(
      "USING COVERING INDEX alert_event_by_tenant_key_created_at (tenant_id=? AND event_key=?)",
    );
  }
});
