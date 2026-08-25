import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

describe("spoof incident migration", () => {
  it("applies tenant-inclusive incident, evidence and timeline ownership", () => {
    const database = new DatabaseSync(":memory:");
    try {
      for (const migration of readdirSync("migrations")
        .filter((name) => name.endsWith(".sql") && name <= "0038_spoof_incident.sql")
        .sort()) {
        database.exec(readFileSync(`migrations/${migration}`, "utf8"));
      }
      for (const table of ["spoof_incident", "spoof_incident_evidence", "spoof_incident_timeline"])
        expect(
          database
            .prepare(`PRAGMA table_info(${table})`)
            .all()
            .some((column) => column.name === "tenant_id" && column.notnull === 1),
        ).toBe(true);
      const foreignKeys = database
        .prepare("PRAGMA foreign_key_list(spoof_incident_evidence)")
        .all();
      expect(
        foreignKeys.filter((key) => key.table === "spoof_incident" && key.from === "tenant_id"),
      ).toHaveLength(1);
      expect(
        foreignKeys.filter((key) => key.table === "spoof_incident" && key.from === "incident_id"),
      ).toHaveLength(1);
    } finally {
      database.close();
    }
  });
});
