import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

describe("pending change migration 0040", () => {
  it("enforces tenant-owned changes, one active record, and cascaded transitions", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
      database.exec(readFileSync("migrations/0040_pending_change.sql", "utf8"));
      database.exec(`INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'A', '2026-08-25T00:00:00.000Z');
        INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('tenant-a', 'example.invalid', '2026-08-25T00:00:00.000Z', 'central', 'token', 1);`);
      const insert =
        database.prepare(`INSERT INTO pending_change (id, tenant_id, policy_domain, record_key, record_kind, record_name, record_type, current_values_json, proposed_values_json, evidence_json, state, detected_at, expires_at)
        VALUES (?, 'tenant-a', 'example.invalid', 'key', 'external-authorization', 'example.invalid', 'TXT', '["bad"]', '["good"]', '{"previousObservedAt":"2026-08-23T00:00:00.000Z","currentObservedAt":"2026-08-24T00:00:00.000Z","heuristic":"managed-record-drift"}', 'pending', '2026-08-25T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`);
      insert.run("change-a");
      expect(() => insert.run("change-b")).toThrow();
      database
        .prepare(
          `INSERT INTO pending_change_transition (tenant_id, change_id, from_state, to_state, actor, detail_json, occurred_at) VALUES ('tenant-a', 'change-a', NULL, 'pending', 'detector', '{}', '2026-08-25T00:00:00.000Z')`,
        )
        .run();
      database
        .prepare("DELETE FROM pending_change WHERE tenant_id = 'tenant-a' AND id = 'change-a'")
        .run();
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM pending_change_transition").get(),
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });
});
