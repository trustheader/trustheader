import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

describe("source entity decision roll-up migration", () => {
  it("rolls up agreement and exposes disagreement without deleting address decisions", () => {
    const database = new DatabaseSync(":memory:");
    try {
      for (const migration of readdirSync("migrations")
        .filter((name) => name.endsWith(".sql") && name < "0033_source_entities.sql")
        .sort()) {
        database.exec(readFileSync(`migrations/${migration}`, "utf8"));
      }
      database
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Synthetic tenant", "2026-08-24T00:00:00.000Z");
      for (const ip of ["192.0.2.1", "192.0.2.2"]) {
        database
          .prepare(`INSERT INTO source (
            tenant_id, ip, provider_key, first_seen, last_seen
          ) VALUES (?, ?, 'catalogue-sender', ?, ?)`)
          .run("tenant-a", ip, "2026-08-24T00:00:00.000Z", "2026-08-24T01:00:00.000Z");
      }
      const insert = database.prepare(`INSERT INTO source_decision (
        tenant_id, source_ip, decision, tags, decided_at, decided_by
      ) VALUES (?, ?, ?, '[]', ?, 'synthetic-operator')`);
      insert.run("tenant-a", "192.0.2.1", "approved", "2026-08-24T02:00:00.000Z");
      insert.run("tenant-a", "192.0.2.2", "unauthorized", "2026-08-24T02:00:00.000Z");

      database.exec(readFileSync("migrations/0033_source_entities.sql", "utf8"));

      expect(
        database
          .prepare(`SELECT decision FROM source_entity_decision
            WHERE tenant_id = ? AND entity_key = ?`)
          .get("tenant-a", "catalogue:catalogue-sender"),
      ).toEqual({ decision: "uncategorized" });
      expect(
        database
          .prepare(`SELECT decision_conflict FROM source_entity
            WHERE tenant_id = ? AND entity_key = ?`)
          .get("tenant-a", "catalogue:catalogue-sender")?.decision_conflict,
      ).toContain("disagree");
      expect(database.prepare("SELECT COUNT(*) AS count FROM source_decision").get()).toEqual({
        count: 2,
      });
    } finally {
      database.close();
    }
  });
});
