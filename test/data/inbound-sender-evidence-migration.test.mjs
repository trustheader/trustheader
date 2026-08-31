import { readFileSync } from "node:fs";

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

describe("inbound sender evidence migration 0064", () => {
  it("adds both tenant-scoped HMAC indexes and bounded mismatch storage", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
      database.exec(readFileSync("migrations/0041_inbound_evidence.sql", "utf8"));
      database.exec(readFileSync("migrations/0064_inbound_sender_evidence.sql", "utf8"));

      const correspondentColumns = database
        .prepare("PRAGMA table_info(correspondent)")
        .all()
        .map((column) => column.name);
      expect(correspondentColumns).toContain("envelope_sender_hmac");
      expect(correspondentColumns).toContain("header_from_hmac");

      const correspondentIndex = database
        .prepare("PRAGMA index_info(correspondent_by_tenant_header_from_hmac)")
        .all()
        .map((column) => column.name);
      expect(correspondentIndex).toEqual(["tenant_id", "header_from_hmac"]);
      const evidenceIndex = database
        .prepare("PRAGMA index_info(inbound_evidence_by_tenant_header_from_hmac)")
        .all()
        .map((column) => column.name);
      expect(evidenceIndex).toEqual(["tenant_id", "header_from_hmac"]);

      expect(() =>
        database.exec(
          "INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'Synthetic tenant', '2026-08-31T00:00:00.000Z')",
        ),
      ).not.toThrow();
      expect(() =>
        database.exec(`INSERT INTO correspondent
          (tenant_id, sender_domain, first_seen_at, last_seen_at, observed_count,
           envelope_sender_hmac, header_from_hmac)
          VALUES ('tenant-a', 'sender.invalid', '2026-08-31T00:00:00.000Z',
                  '2026-08-31T00:00:00.000Z', 1, '${"a".repeat(64)}', '${"b".repeat(64)}')`),
      ).not.toThrow();
      expect(() =>
        database.exec(`INSERT INTO inbound_evidence
          (tenant_id, evidence_id, correspondent_sender_domain, received_at, classification,
           dimensions_json, verdicts_json, verdict_provenance, display_name_mismatch)
          VALUES ('tenant-a', 'bad', 'sender.invalid', '2026-08-31T00:00:00.000Z',
                  'dual-delivery', '{}', '[]', 'unverified-channel', 'dishonest')`),
      ).toThrow();
      expect(() =>
        database.exec(`UPDATE correspondent SET header_from_hmac = NULL
          WHERE tenant_id = 'tenant-a' AND sender_domain = 'sender.invalid'`),
      ).toThrow();
    } finally {
      database.close();
    }
  });
});
