import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";
import { loadMigrations } from "../../support/migrated-database";

const root = join(import.meta.dirname, "..", "..", "..");
const window = {
  tenantId: "tenant-a",
  previousFrom: "2026-06-21T00:00:00.000Z",
  from: "2026-07-21T00:00:00.000Z",
  to: "2026-08-20T00:00:00.000Z",
};

describe("diagnostics totals against the applied schema", () => {
  it("sums at most the two adjacent 30-day daily-counter windows", () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'A', '2026-01-01T00:00:00.000Z');
        INSERT INTO diagnostics_daily_counters (tenant_id, day, tenant_attributed_received_payloads)
          VALUES ('tenant-a', '2026-06-21', 2), ('tenant-a', '2026-07-21', 3);
      `);

      const rows = database
        .prepare(projectionTotalsSql())
        .all(
          window.tenantId,
          window.previousFrom.slice(0, 10),
          window.from.slice(0, 10),
          window.to.slice(0, 10),
        );
      expect(rows).toEqual([
        expect.objectContaining({ window: "current", tenant_attributed_received_payloads: 3 }),
        expect.objectContaining({ window: "previous", tenant_attributed_received_payloads: 2 }),
      ]);
    } finally {
      database.close();
    }
  });
});

function applyMigrations(database) {
  loadMigrations(database);
}

function projectionTotalsSql() {
  return sqlConstant("projectionTotalsSql");
}

function sqlConstant(name) {
  const source = readFileSync(
    join(root, "src", "features", "diagnostics", "repository.ts"),
    "utf8",
  );
  const match = source.match(new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`, "u"));
  if (match?.[1] === undefined) throw new Error(`diagnostics ${name} SQL was not found`);
  return match[1];
}
