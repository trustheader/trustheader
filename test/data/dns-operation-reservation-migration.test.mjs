import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

describe("DNS operation reservation migration 0048", () => {
  it("preserves one immutable reservation and one ledger row per tenant operation", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
      database.exec(readFileSync("migrations/0048_dns_operation_reservation.sql", "utf8"));
      database.exec(
        "INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'A', '2026-08-26T00:00:00.000Z'), ('tenant-b', 'B', '2026-08-26T00:00:00.000Z')",
      );
      database.exec(`INSERT INTO dns_operation
        (operation_id, tenant_id, canonical_fingerprint, name, record_type, expected_current_json, proposed_json, first_attempt_at, state, attempts)
        VALUES ('01K3C000000000000000000001', 'tenant-a', 'fingerprint', '_report.example.invalid', 'TXT', '["old"]', '["new"]', '2026-08-26T00:00:00.000Z', 'reserved', 1)`);
      expect(() =>
        database.exec(`INSERT INTO dns_operation
        (operation_id, tenant_id, canonical_fingerprint, name, record_type, expected_current_json, proposed_json, first_attempt_at, state, attempts)
        VALUES ('01K3C000000000000000000001', 'tenant-a', 'different', '_report.example.invalid', 'TXT', '["old"]', '["other"]', '2026-08-26T01:00:00.000Z', 'reserved', 1)`),
      ).toThrow();
      database.exec(`INSERT INTO dns_operation
        (operation_id, tenant_id, canonical_fingerprint, name, record_type, expected_current_json, proposed_json, first_attempt_at, state, attempts)
        VALUES ('01K3C000000000000000000001', 'tenant-b', 'tenant-b-fingerprint', '_report.example.invalid', 'TXT', '[]', '["tenant-b"]', '2026-08-26T00:00:00.000Z', 'reserved', 1)`);
      database.exec(`UPDATE dns_operation SET state = 'read-back-ok'
        WHERE tenant_id = 'tenant-a' AND operation_id = '01K3C000000000000000000001';
        INSERT INTO dns_operation_ledger (tenant_id, operation_id, name, record_type, expected_current_json, proposed_json, occurred_at)
        VALUES ('tenant-a', '01K3C000000000000000000001', '_report.example.invalid', 'TXT', '["old"]', '["new"]', '2026-08-26T00:00:01.000Z');`);
      expect(database.prepare("SELECT COUNT(*) AS count FROM dns_operation_ledger").get()).toEqual({
        count: 1,
      });
      expect(database.prepare("SELECT COUNT(*) AS count FROM dns_operation").get()).toEqual({
        count: 2,
      });
    } finally {
      database.close();
    }
  });
});
