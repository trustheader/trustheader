import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

describe("hosted SPF state migration 0049", () => {
  it("keeps tenant-scoped targets, immutable revisions, history, and portability rows", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
      database.exec(readFileSync("migrations/0049_hosted_spf_state.sql", "utf8"));
      database.exec(`INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'A', '2026-08-26T00:00:00.000Z');
        INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('tenant-a', 'example.invalid', '2026-08-26T00:00:00.000Z', 'central', 'token', 1);
        INSERT INTO hosted_spf_target (tenant_id, target_id, policy_domain, status, created_at, updated_at)
        VALUES ('tenant-a', 'opaque-target', 'example.invalid', 'pending', '2026-08-26T00:00:00.000Z', '2026-08-26T00:00:00.000Z');`);
      expect(() =>
        database.exec(`INSERT INTO hosted_spf_target (tenant_id, target_id, policy_domain, status, created_at, updated_at)
        VALUES ('tenant-a', 'other-target', 'example.invalid', 'pending', '2026-08-26T00:00:00.000Z', '2026-08-26T00:00:00.000Z')`),
      ).toThrow();
      database.exec(`INSERT INTO hosted_spf_portability_bundle (tenant_id, target_id, portable_record, staged_at, cleanup_after)
        VALUES ('tenant-a', 'opaque-target', 'v=spf1 ip4:8.8.8.0/24 -all', '2026-08-26T00:00:00.000Z', '2026-09-25T00:00:00.000Z')`);
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM hosted_spf_portability_bundle").get(),
      ).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });
});
