import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

describe("registration permanent outcome migration 0091", () => {
  it("preserves all historical outcomes, composite identity, checks, index and cascading FK", () => {
    const database = new DatabaseSync(":memory:");
    try {
      for (const file of [
        "0001_initial.sql",
        "0056_registration_refresh_outcome.sql",
        "0057_registration_refresh_outcome_kind.sql",
      ]) {
        database.exec(readFileSync(`migrations/${file}`, "utf8"));
      }
      database.exec("PRAGMA foreign_keys = ON");
      database.exec("INSERT INTO tenant VALUES ('tenant-a', 'Synthetic', '2026-10-11')");
      for (const outcome of ["no-rdap-service", "unavailable", "skipped"]) {
        database
          .prepare(
            "INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run("tenant-a", `${outcome}.example.invalid`, "2026-10-11", "central", outcome, 1);
        database
          .prepare("INSERT INTO registration_refresh_outcome VALUES (?, ?, ?, ?)")
          .run("tenant-a", `${outcome}.example.invalid`, outcome, "2026-10-11");
      }
      const before = database
        .prepare("SELECT * FROM registration_refresh_outcome ORDER BY domain")
        .all();
      const foreignKeys = database
        .prepare("PRAGMA foreign_key_list('registration_refresh_outcome')")
        .all();
      const indexes = database.prepare("PRAGMA index_list('registration_refresh_outcome')").all();
      database.exec(readFileSync("migrations/0091_registration_permanent_outcome.sql", "utf8"));
      expect(
        database.prepare("SELECT * FROM registration_refresh_outcome ORDER BY domain").all(),
      ).toEqual(before);
      expect(
        database.prepare("PRAGMA foreign_key_list('registration_refresh_outcome')").all(),
      ).toEqual(foreignKeys);
      expect(database.prepare("PRAGMA index_list('registration_refresh_outcome')").all()).toEqual(
        indexes,
      );
      for (const outcome of ["permanent-failure", "not-found"]) {
        database
          .prepare("UPDATE registration_refresh_outcome SET outcome = ? WHERE domain = ?")
          .run(outcome, "skipped.example.invalid");
      }
      expect(() =>
        database.exec("UPDATE registration_refresh_outcome SET outcome = 'unknown'"),
      ).toThrow(/CHECK/u);
      expect(() =>
        database.exec("UPDATE registration_refresh_outcome SET recorded_at = NULL"),
      ).toThrow(/NOT NULL/u);
      expect(() =>
        database.exec("UPDATE registration_refresh_outcome SET tenant_id = 'tenant-b'"),
      ).toThrow(/FOREIGN KEY/u);
      expect(() =>
        database.exec(
          "INSERT INTO registration_refresh_outcome SELECT * FROM registration_refresh_outcome",
        ),
      ).toThrow(/UNIQUE/u);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      database.exec("DELETE FROM monitored_domain WHERE domain = 'skipped.example.invalid'");
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM registration_refresh_outcome").get(),
      ).toEqual({ count: 2 });
    } finally {
      database.close();
    }
  });
});
