import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  EFFECTIVE_SOURCE_DECISION,
  sourceDecisionJoins,
} from "../../../src/features/sources/effective-decision";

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

describe("confirmed reverse-DNS source entity migration", () => {
  it("remaps unconfirmed ptr-base-domain addresses without deleting operator decisions", () => {
    const database = new DatabaseSync(":memory:");
    try {
      for (const migration of readdirSync("migrations")
        .filter((name) => name.endsWith(".sql") && name < "0107_confirmed_rdns_source_entities.sql")
        .sort()) {
        database.exec(readFileSync(`migrations/${migration}`, "utf8"));
      }
      const insertTenant = database.prepare(
        "INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)",
      );
      insertTenant.run("tenant-a", "Tenant A", "2026-08-24T00:00:00.000Z");
      insertTenant.run("tenant-b", "Tenant B", "2026-08-24T00:00:00.000Z");

      const insertSource = database.prepare(`INSERT INTO source (
        tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key, first_seen, last_seen
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      // Confirmed PTR stays linked to domain:sender.example.
      insertSource.run(
        "tenant-a",
        "192.0.2.10",
        "mail.sender.example",
        1,
        64500,
        "Confirmed Network",
        null,
        "2026-08-24T00:00:00.000Z",
        "2026-08-24T01:00:00.000Z",
      );
      // Forward mismatch with ASN and an explicit per-address decision moves to asn:64501.
      insertSource.run(
        "tenant-a",
        "198.51.100.20",
        "mail.sender.example",
        0,
        64501,
        "Example Transit",
        null,
        "2026-08-24T00:00:00.000Z",
        "2026-08-24T01:00:00.000Z",
      );
      // Unchecked/failed forward lookup (NULL) with same ASN also moves to asn:64501.
      insertSource.run(
        "tenant-a",
        "198.51.100.21",
        "broken.sender.example",
        null,
        64501,
        null,
        null,
        "2026-08-24T00:00:00.000Z",
        "2026-08-24T01:00:00.000Z",
      );
      // Unconfirmed PTR with no ASN moves to address:<ip>; sole member of domain:orphan.example.
      insertSource.run(
        "tenant-a",
        "198.51.100.22",
        "mail.orphan.example",
        null,
        null,
        null,
        null,
        "2026-08-24T00:00:00.000Z",
        "2026-08-24T01:00:00.000Z",
      );
      // Non-PTR catalogue entity stays untouched even when fcrdns_ok is 0.
      insertSource.run(
        "tenant-a",
        "198.51.100.23",
        "mail.other.example",
        0,
        64502,
        "Other Network",
        "google-workspace",
        "2026-08-24T00:00:00.000Z",
        "2026-08-24T01:00:00.000Z",
      );
      // Same IP in another tenant with confirmed PTR stays untouched.
      insertSource.run(
        "tenant-b",
        "198.51.100.20",
        "mail.sender.example",
        1,
        64501,
        "Example Transit",
        null,
        "2026-08-24T00:00:00.000Z",
        "2026-08-24T01:00:00.000Z",
      );

      const insertEntity = database.prepare(`INSERT INTO source_entity (
        tenant_id, entity_key, name, attribution, weak
      ) VALUES (?, ?, ?, ?, ?)`);
      insertEntity.run("tenant-a", "domain:sender.example", "sender.example", "ptr-base-domain", 0);
      insertEntity.run("tenant-a", "domain:orphan.example", "orphan.example", "ptr-base-domain", 0);
      insertEntity.run(
        "tenant-a",
        "catalogue:google-workspace",
        "Google Workspace",
        "catalogue",
        0,
      );
      insertEntity.run("tenant-b", "domain:sender.example", "sender.example", "ptr-base-domain", 0);

      const insertLink = database.prepare(
        "INSERT INTO source_entity_address (tenant_id, source_ip, entity_key) VALUES (?, ?, ?)",
      );
      insertLink.run("tenant-a", "192.0.2.10", "domain:sender.example");
      insertLink.run("tenant-a", "198.51.100.20", "domain:sender.example");
      insertLink.run("tenant-a", "198.51.100.21", "domain:sender.example");
      insertLink.run("tenant-a", "198.51.100.22", "domain:orphan.example");
      insertLink.run("tenant-a", "198.51.100.23", "catalogue:google-workspace");
      insertLink.run("tenant-b", "198.51.100.20", "domain:sender.example");

      const insertEntityDecision = database.prepare(`INSERT INTO source_entity_decision (
        tenant_id, entity_key, decision, operator_override, decided_at, decided_by
      ) VALUES (?, ?, ?, 1, ?, 'synthetic-operator')`);
      insertEntityDecision.run(
        "tenant-a",
        "domain:sender.example",
        "authorized",
        "2026-08-24T02:00:00.000Z",
      );
      insertEntityDecision.run(
        "tenant-a",
        "domain:orphan.example",
        "unauthorized",
        "2026-08-24T02:00:00.000Z",
      );

      database
        .prepare(`INSERT INTO source_decision (
          tenant_id, source_ip, decision, tags, note, decided_at, decided_by
        ) VALUES (?, ?, ?, '[]', ?, ?, 'synthetic-operator')`)
        .run("tenant-a", "198.51.100.20", "unauthorized", "Reviewed", "2026-08-24T02:30:00.000Z");

      const migrationSql = readFileSync(
        "migrations/0107_confirmed_rdns_source_entities.sql",
        "utf8",
      );
      database.exec(migrationSql);

      const effectiveRows = database
        .prepare(`
          SELECT source.tenant_id, source.ip, decision_address.entity_key,
                 decision_entity.name, decision_entity.attribution, decision_entity.weak,
                 ${EFFECTIVE_SOURCE_DECISION} AS effective_decision
            FROM source
            ${sourceDecisionJoins("source.tenant_id", "source.ip")}
           ORDER BY source.tenant_id, source.ip
        `)
        .all()
        .map((row) => ({ ...row }));

      expect(effectiveRows).toEqual([
        {
          tenant_id: "tenant-a",
          ip: "192.0.2.10",
          entity_key: "domain:sender.example",
          name: "sender.example",
          attribution: "ptr-base-domain",
          weak: 0,
          effective_decision: "authorized",
        },
        {
          tenant_id: "tenant-a",
          ip: "198.51.100.20",
          entity_key: "asn:64501",
          name: "Example Transit",
          attribution: "asn-weak",
          weak: 1,
          effective_decision: "unauthorized",
        },
        {
          tenant_id: "tenant-a",
          ip: "198.51.100.21",
          entity_key: "asn:64501",
          name: "Example Transit",
          attribution: "asn-weak",
          weak: 1,
          effective_decision: "uncategorized",
        },
        {
          tenant_id: "tenant-a",
          ip: "198.51.100.22",
          entity_key: "address:198.51.100.22",
          name: "198.51.100.22",
          attribution: "unresolved",
          weak: 0,
          effective_decision: "uncategorized",
        },
        {
          tenant_id: "tenant-a",
          ip: "198.51.100.23",
          entity_key: "catalogue:google-workspace",
          name: "Google Workspace",
          attribution: "catalogue",
          weak: 0,
          effective_decision: "uncategorized",
        },
        {
          tenant_id: "tenant-b",
          ip: "198.51.100.20",
          entity_key: "domain:sender.example",
          name: "sender.example",
          attribution: "ptr-base-domain",
          weak: 0,
          effective_decision: "uncategorized",
        },
      ]);

      // Neither entity decisions nor per-address decisions are deleted.
      expect(
        database
          .prepare(
            "SELECT tenant_id, entity_key, decision FROM source_entity_decision ORDER BY tenant_id, entity_key",
          )
          .all()
          .map((row) => ({ ...row })),
      ).toEqual([
        { tenant_id: "tenant-a", entity_key: "domain:orphan.example", decision: "unauthorized" },
        { tenant_id: "tenant-a", entity_key: "domain:sender.example", decision: "authorized" },
      ]);
      expect(
        database
          .prepare("SELECT tenant_id, source_ip, decision, note FROM source_decision")
          .all()
          .map((row) => ({ ...row })),
      ).toEqual([
        {
          tenant_id: "tenant-a",
          source_ip: "198.51.100.20",
          decision: "unauthorized",
          note: "Reviewed",
        },
      ]);

      // Re-running the migration statements is idempotent.
      database.exec(migrationSql);
      expect(
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM source_entity_address WHERE tenant_id = 'tenant-a' AND entity_key = 'domain:sender.example'",
          )
          .get(),
      ).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });
});
