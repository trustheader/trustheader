import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "migrations");

// Migration 0093 makes selector history deletes bounded (issue #656). The 0081 drift view, which
// recomputes the newest twelve per selector from the authoritative snapshot store, is the
// oracle: after every delete the projection must equal it.
describe("bounded selector history deletes", () => {
  it("deleting the oldest snapshot never rewrites the projection", () => {
    withDatabase((database) => {
      seed(database, "scope.invalid", 30);
      for (let remaining = 30; remaining > 0; remaining -= 1) {
        const oldest = database
          .prepare(
            `SELECT id FROM domain_dns_snapshot
             WHERE tenant_id = 'tenant-a' AND domain = 'scope.invalid'
             ORDER BY observed_at, id LIMIT 1`,
          )
          .get().id;
        const owned = ownedRows(database, oldest);
        const before = totalChanges(database);
        database
          .prepare("DELETE FROM domain_dns_snapshot WHERE tenant_id = 'tenant-a' AND id = ?")
          .run(oldest);
        // Exactly the snapshot and the rows it owns change: no selector cohort is refilled.
        expect(totalChanges(database) - before).toBe(owned);
        assertHealthy(database);
      }
    });
  });

  it("refills the projection when a snapshot inside the newest twelve is deleted", () => {
    withDatabase((database) => {
      seed(database, "scope.invalid", 30);
      for (const id of ["scope.invalid-0029", "scope.invalid-0020", "scope.invalid-0005"]) {
        database
          .prepare("DELETE FROM domain_dns_snapshot WHERE tenant_id = 'tenant-a' AND id = ?")
          .run(id);
        assertHealthy(database);
      }
      expect(selectorSnapshots(database, "common-0")).toEqual(
        [28, 27, 26, 25, 24, 23, 22, 21, 19, 18, 17, 16].map((index) => snapshotId(index)),
      );
    });
  });

  it("keeps the projection equal to the authoritative store across mixed deletes", () => {
    for (const seedValue of [1, 7, 42]) {
      withDatabase((database) => {
        seed(database, "scope.invalid", 30);
        seed(database, "other.invalid", 30);
        const random = lcg(seedValue);
        for (let step = 0; step < 40; step += 1) {
          const ids = database
            .prepare("SELECT id FROM domain_dns_snapshot WHERE tenant_id = 'tenant-a' ORDER BY id")
            .all()
            .map((row) => row.id);
          if (ids.length === 0) break;
          const id = ids[Math.floor(random() * ids.length)];
          if (random() < 0.5) {
            database
              .prepare("DELETE FROM domain_dns_snapshot WHERE tenant_id = 'tenant-a' AND id = ?")
              .run(id);
          } else {
            const records = database
              .prepare(
                `SELECT selector_key, answer_index FROM domain_dns_snapshot_record
                 WHERE tenant_id = 'tenant-a' AND snapshot_id = ? AND record_kind = 'dkim'
                 ORDER BY selector_key, answer_index`,
              )
              .all(id);
            if (records.length === 0) continue;
            const target = records[Math.floor(random() * records.length)];
            database
              .prepare(
                `DELETE FROM domain_dns_snapshot_record
                 WHERE tenant_id = 'tenant-a' AND snapshot_id = ? AND selector_key = ?
                   AND answer_index = ?`,
              )
              .run(id, target.selector_key, target.answer_index);
          }
          assertHealthy(database);
        }
      });
    }
  });

  it("stays consistent when one statement deletes many snapshots newest first", () => {
    withDatabase((database) => {
      seed(database, "scope.invalid", 30);
      seed(database, "other.invalid", 30);
      database.exec(`DELETE FROM domain_dns_snapshot
        WHERE tenant_id = 'tenant-a' AND rowid IN (
          SELECT rowid FROM domain_dns_snapshot
          WHERE tenant_id = 'tenant-a' AND domain = 'scope.invalid'
          ORDER BY observed_at DESC LIMIT 20
        )`);
      assertHealthy(database);
      database.exec(
        "DELETE FROM monitored_domain WHERE tenant_id = 'tenant-a' AND domain = 'scope.invalid'",
      );
      assertHealthy(database);
      expect(
        database
          .prepare(
            `SELECT count(*) AS count FROM dkim_selector_snapshot_history
             WHERE tenant_id = 'tenant-a' AND domain = 'other.invalid'`,
          )
          .get().count,
      ).toBeGreaterThan(0);
    });
  });

  it("keeps the drift view empty across record and observed_at updates with neighbour history", () => {
    withDatabase((database) => {
      seed(database, "scope.invalid", 30);
      seed(database, "other.invalid", 30);

      // Rename a selector inside the newest twelve so the older 13th snapshot is re-admitted.
      database
        .prepare(
          `UPDATE domain_dns_snapshot_record
           SET selector_key = 'rotated', lookup_name = 'rotated._domainkey'
           WHERE tenant_id = 'tenant-a' AND snapshot_id = 'scope.invalid-0029'
             AND record_kind = 'dkim' AND record_type = 'TXT' AND selector_key = 'common-0'`,
        )
        .run();
      assertHealthy(database);
      expect(selectorSnapshots(database, "common-0")).toContain(snapshotId(17));
      expect(selectorSnapshots(database, "rotated")).toEqual(["scope.invalid-0029"]);

      // Demote a DKIM TXT record to CNAME and promote it back to TXT.
      database
        .prepare(
          `UPDATE domain_dns_snapshot_record
           SET record_type = 'CNAME'
           WHERE tenant_id = 'tenant-a' AND snapshot_id = 'scope.invalid-0028'
             AND record_kind = 'dkim' AND record_type = 'TXT' AND selector_key = 'common-0'`,
        )
        .run();
      assertHealthy(database);
      expect(selectorSnapshots(database, "common-0")).toContain(snapshotId(16));

      database
        .prepare(
          `UPDATE domain_dns_snapshot_record
           SET record_type = 'TXT'
           WHERE tenant_id = 'tenant-a' AND snapshot_id = 'scope.invalid-0028'
             AND record_kind = 'dkim' AND record_type = 'CNAME' AND selector_key = 'common-0'`,
        )
        .run();
      assertHealthy(database);

      // Promote an old snapshot past the newest twelve, then move a newer snapshot behind it.
      database
        .prepare(
          `UPDATE domain_dns_snapshot
           SET observed_at = '2026-09-01T00:00:00.000Z'
           WHERE tenant_id = 'tenant-a' AND id = 'scope.invalid-0001'`,
        )
        .run();
      assertHealthy(database);
      expect(selectorSnapshots(database, "common-0")[0]).toBe("scope.invalid-0001");

      database
        .prepare(
          `UPDATE domain_dns_snapshot
           SET observed_at = '2026-07-01T00:00:00.000Z'
           WHERE tenant_id = 'tenant-a' AND id = 'scope.invalid-0027'`,
        )
        .run();
      assertHealthy(database);
    });
  });

  it("cascades monitored_domain deletes cleanly into dkim_key_observation without dropping immutability", () => {
    withDatabase((database) => {
      seed(database, "scope.invalid", 15);
      seed(database, "other.invalid", 15);

      expect(() =>
        database
          .prepare(
            "UPDATE dkim_key_observation SET key_fingerprint = 'changed' WHERE tenant_id = 'tenant-a' AND domain = 'scope.invalid'",
          )
          .run(),
      ).toThrow(/immutable/u);

      database.exec(
        "DELETE FROM monitored_domain WHERE tenant_id = 'tenant-a' AND domain = 'scope.invalid'",
      );
      assertHealthy(database);

      expect(
        database
          .prepare(
            "SELECT count(*) AS count FROM dkim_key_observation WHERE tenant_id = 'tenant-a' AND domain = 'scope.invalid'",
          )
          .get().count,
      ).toBe(0);
      expect(
        database
          .prepare(
            "SELECT count(*) AS count FROM dkim_key_observation WHERE tenant_id = 'tenant-a' AND domain = 'other.invalid'",
          )
          .get().count,
      ).toBe(15);
    });
  });
});

function withDatabase(check) {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("PRAGMA foreign_keys = ON");
    for (const name of readdirSync(migrationsDirectory)
      .filter((name) => /^\d{4}_.*\.sql$/.test(name))
      .sort()) {
      database.exec(readFileSync(join(migrationsDirectory, name), "utf8"));
    }
    database.exec(`INSERT OR IGNORE INTO tenant (tenant_id, name, created_at)
      VALUES ('tenant-a', 'Shape A', '2026-01-01T00:00:00.000Z')`);
    check(database);
  } finally {
    database.close();
  }
}

function snapshotId(index, domain = "scope.invalid") {
  return `${domain}-${String(index).padStart(4, "0")}`;
}

// Common selectors in every snapshot, one written in mixed case, a selector unique to each
// snapshot, one seen every third snapshot, a second answer on some, a tie on observed_at, and
// records that are not DKIM TXT.
function seed(database, domain, count) {
  database
    .prepare(`INSERT INTO monitored_domain
      (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
      VALUES ('tenant-a', ?, '2026-01-01T00:00:00.000Z', 'central', ?, 1)`)
    .run(domain, `token-${domain}`);
  for (let index = 0; index < count; index += 1) {
    const id = snapshotId(index, domain);
    const hour = index === 11 ? 10 : index;
    database
      .prepare(`INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
        VALUES ('tenant-a', ?, ?, ?, 'scheduled')`)
      .run(id, domain, `2026-08-01T${String(hour).padStart(2, "0")}:00:00.000Z`);
    const selectors = ["common-0", "common-1", "common-2", index % 2 ? "MIXED" : "mixed"];
    selectors.push(`rare-${String(index)}`);
    if (index % 3 === 0) selectors.push("sporadic");
    for (const selector of selectors) record(database, id, selector, 0);
    if (index % 4 === 0) record(database, id, "common-1", 1);
    record(database, id, "cname-only", 0, "dkim", "CNAME");
    record(database, id, "", 0, "mx", "MX");
    database
      .prepare(`INSERT INTO dkim_key_observation
        (tenant_id, snapshot_id, domain, selector, lookup_name, observed_at, state,
         answer_count, key_fingerprint, cname_target)
        SELECT tenant_id, id, domain, 'common-0', 'common-0._domainkey', observed_at,
               'present', 1, 'fp', NULL
        FROM domain_dns_snapshot WHERE tenant_id = 'tenant-a' AND id = ?`)
      .run(id);
  }
  assertHealthy(database);
}

function record(database, id, selector, answerIndex, kind = "dkim", type = "TXT") {
  database
    .prepare(`INSERT INTO domain_dns_snapshot_record
      (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key,
       answer_index, state, value)
      VALUES ('tenant-a', ?, ?, ?, ?, ?, ?, 'present', 'shape-only')`)
    .run(id, kind, `${selector || "mx"}._domainkey`, type, selector, answerIndex);
}

function ownedRows(database, id) {
  const count = (sql) => database.prepare(sql).get("tenant-a", id).count;
  return (
    1 +
    count(
      "SELECT count(*) AS count FROM domain_dns_snapshot_record WHERE tenant_id = ? AND snapshot_id = ?",
    ) +
    count(
      "SELECT count(*) AS count FROM dkim_key_observation WHERE tenant_id = ? AND snapshot_id = ?",
    ) +
    count(
      "SELECT count(*) AS count FROM dkim_selector_snapshot_history WHERE tenant_id = ? AND snapshot_id = ?",
    )
  );
}

function selectorSnapshots(database, selector) {
  return database
    .prepare(
      `SELECT snapshot_id FROM dkim_selector_snapshot_history
       WHERE tenant_id = 'tenant-a' AND domain = 'scope.invalid' AND selector_key = ?
       ORDER BY observed_at DESC, snapshot_id DESC`,
    )
    .all(selector)
    .map((row) => row.snapshot_id);
}

function totalChanges(database) {
  return database.prepare("SELECT total_changes() AS count").get().count;
}

function lcg(seedValue) {
  let state = seedValue >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function assertHealthy(database) {
  expect(database.prepare("SELECT * FROM dkim_selector_snapshot_history_drift").all()).toEqual([]);
  expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}
