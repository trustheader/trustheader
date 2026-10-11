import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

it("upgrades old lifecycle and live lease rows without losing evidence or weakening constraints", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const migration = "0090_pre_resolution_replay_attempts.sql";
    for (const file of readdirSync("migrations")
      .filter((name) => name.endsWith(".sql") && name < migration)
      .sort()) {
      sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
    }
    sqlite.exec("PRAGMA foreign_keys = ON");
    const insert = sqlite.prepare(
      "INSERT INTO pre_resolution_ingest_archive (r2_key, received_at, resolution_outcome, first_observed_at, raw_deleted_at) VALUES (?, ?, ?, ?, ?)",
    );
    const receivedAt = "2026-09-01T00:00:00Z";
    insert.run("raw/unknown/2026-09-01/old.eml", receivedAt, "inactive", receivedAt, null);
    insert.run(
      "raw/unknown/2026-09-01/deleted.eml",
      receivedAt,
      "ambiguous",
      receivedAt,
      "2026-10-01T00:00:00Z",
    );
    sqlite.exec(
      "INSERT INTO pre_resolution_processing_lease VALUES ('raw/unknown/2026-09-01/old.eml', 'live', 'processing', 1000, 901000)",
    );
    const before = sqlite
      .prepare("SELECT * FROM pre_resolution_ingest_archive ORDER BY r2_key")
      .all();
    const lease = sqlite.prepare("SELECT * FROM pre_resolution_processing_lease").all();
    sqlite.exec(readFileSync(`migrations/${migration}`, "utf8"));
    expect(
      sqlite.prepare("SELECT * FROM pre_resolution_ingest_archive ORDER BY r2_key").all(),
    ).toEqual(before.map((row) => ({ ...row, replay_attempts: 0 })));
    expect(sqlite.prepare("SELECT * FROM pre_resolution_processing_lease").all()).toEqual(lease);
    for (const invalid of [-1, 9, 1.5, null]) {
      expect(() =>
        sqlite.prepare("UPDATE pre_resolution_ingest_archive SET replay_attempts = ?").run(invalid),
      ).toThrow();
    }
    expect(() =>
      sqlite.exec(
        "INSERT INTO pre_resolution_processing_lease VALUES ('absent', 'claim', 'replay', 1, 2)",
      ),
    ).toThrow(/FOREIGN KEY/u);
    expect(() =>
      sqlite.exec("UPDATE pre_resolution_ingest_archive SET resolution_outcome = 'invented'"),
    ).toThrow();
    expect(() =>
      insert.run("raw/unknown/2026-09-01/old.eml", receivedAt, "unknown", receivedAt, null),
    ).toThrow(/UNIQUE/u);
    sqlite.exec(
      "DELETE FROM pre_resolution_ingest_archive WHERE r2_key = 'raw/unknown/2026-09-01/old.eml'",
    );
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM pre_resolution_processing_lease").get(),
    ).toEqual({ n: 0 });
    expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    sqlite.close();
  }
});
