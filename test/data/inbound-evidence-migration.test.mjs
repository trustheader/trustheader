import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

describe("inbound evidence migration", () => {
  it("enforces tenant-inclusive correspondence and unverified provenance", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
      database.exec(readFileSync("migrations/0041_inbound_evidence.sql", "utf8"));
      database
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Synthetic A", "2026-08-24T00:00:00.000Z");
      database
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-b", "Synthetic B", "2026-08-24T00:00:00.000Z");
      database
        .prepare(`INSERT INTO correspondent (
          tenant_id, sender_domain, first_seen_at, last_seen_at, observed_count
        ) VALUES (?, ?, ?, ?, 1)`)
        .run("tenant-a", "source.invalid", "now", "now");

      const insert = database.prepare(`INSERT INTO inbound_evidence (
        tenant_id, evidence_id, correspondent_sender_domain, received_at,
        classification, dimensions_json, verdicts_json, verdict_provenance
      ) VALUES (?, ?, ?, ?, ?, '{}', '[]', ?)`);
      expect(() =>
        insert.run(
          "tenant-b",
          "evidence-cross-tenant",
          "source.invalid",
          "now",
          "dual-delivery",
          "unverified-channel",
        ),
      ).toThrow(/FOREIGN KEY/);
      expect(() =>
        insert.run(
          "tenant-a",
          "evidence-trusted",
          "source.invalid",
          "now",
          "dual-delivery",
          "trusted",
        ),
      ).toThrow(/CHECK/);
    } finally {
      database.close();
    }
  });

  it("contains no raw-content storage columns", () => {
    const migration = readFileSync("migrations/0041_inbound_evidence.sql", "utf8").toLowerCase();
    for (const forbidden of ["body", "subject", "r2_key", "raw_message", "local_part"])
      expect(migration).not.toContain(forbidden);
  });
});
