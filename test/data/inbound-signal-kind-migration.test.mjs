import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

describe("inbound signal kind migration 0062", () => {
  it("preserves existing rows and adds only the newly-registered signal kind", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
      database.exec(readFileSync("migrations/0041_inbound_evidence.sql", "utf8"));
      database.exec(readFileSync("migrations/0046_inbound_signal.sql", "utf8"));
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-a', 'Synthetic tenant', '2026-08-30T00:00:00.000Z');
        INSERT INTO correspondent (tenant_id, sender_domain, first_seen_at, last_seen_at, observed_count)
        VALUES ('tenant-a', 'sender.invalid', '2026-08-30T00:00:00.000Z', '2026-08-30T00:00:00.000Z', 1);
        INSERT INTO inbound_signal (
          tenant_id, signal_id, kind, subject_correspondent_domain, evidence_json, observed_at, dedupe_key
        ) VALUES (
          'tenant-a', 'existing', 'self-spoof', 'sender.invalid', '{}', '2026-08-30T00:00:00.000Z', 'existing'
        );
      `);

      database.exec(readFileSync("migrations/0062_inbound_signal_newly_registered.sql", "utf8"));
      database
        .prepare(`INSERT INTO inbound_signal (
          tenant_id, signal_id, kind, subject_correspondent_domain, evidence_json, observed_at, dedupe_key
        ) VALUES (?, ?, ?, ?, '{}', ?, ?)`)
        .run(
          "tenant-a",
          "newly-registered",
          "newly-registered",
          "sender.invalid",
          "2026-08-30T00:00:00.000Z",
          "newly-registered",
        );

      expect(
        database.prepare("SELECT signal_id, kind FROM inbound_signal ORDER BY signal_id").all(),
      ).toEqual([
        { signal_id: "existing", kind: "self-spoof" },
        { signal_id: "newly-registered", kind: "newly-registered" },
      ]);
      expect(() =>
        database
          .prepare(`UPDATE inbound_signal SET kind = ? WHERE tenant_id = ? AND signal_id = ?`)
          .run("unexpected", "tenant-a", "existing"),
      ).toThrow(/CHECK/u);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(
        database
          .prepare("PRAGMA index_list('inbound_signal')")
          .all()
          .map((index) => index.name),
      ).toContain("inbound_signal_by_tenant_subject_observed");
      database
        .prepare("DELETE FROM correspondent WHERE tenant_id = ? AND sender_domain = ?")
        .run("tenant-a", "sender.invalid");
      expect(database.prepare("SELECT COUNT(*) AS count FROM inbound_signal").get()).toEqual({
        count: 0,
      });
    } finally {
      database.close();
    }
  });
});
