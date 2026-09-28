import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { TenantDatabase } from "../../../src/data/tenant";
import { loadInboundQuality } from "../../../src/features/inbound/read-model-quality";

const A = "a".repeat(32);
const B = "b".repeat(32);
const C = "c".repeat(32);
const before = "2026-09-09T00:00:00.000Z";
const now = "2026-09-09T01:00:00.000Z";
function fixture() {
  const db = new DatabaseSync(":memory:");
  for (const file of [
    "0001_initial",
    "0041_inbound_evidence",
    "0046_inbound_signal",
    "0052_inbound_channel",
    "0064_inbound_sender_evidence",
    "0067_inbound_receiving_route",
    "0080_inbound_receiving_channel_v2",
    "0083_remove_inbound_receiving_compatibility",
    "0088_inbound_channel_assessability",
  ])
    db.exec(readFileSync(`migrations/${file}.sql`, "utf8"));
  for (const tenant of ["tenant-a", "tenant-b"])
    db.prepare("INSERT INTO tenant (tenant_id,name,created_at) VALUES (?,?,?)").run(
      tenant,
      "Synthetic",
      before,
    );
  for (const [tenant, channel] of [
    ["tenant-a", A],
    ["tenant-a", B],
    ["tenant-b", C],
  ] as const) {
    db.prepare(
      "INSERT INTO inbound_channel_v2 (tenant_id,channel_id,opt_in_state,address_token,provider_path,receipt_verification_state,enabled_at,updated_at) VALUES (?,?,'enabled',?,'microsoft-365','unverified',?,?)",
    ).run(tenant, channel, channel[0]?.repeat(48) ?? "", before, before);
    db.prepare(
      "INSERT OR IGNORE INTO monitored_domain (tenant_id,domain,added_at,ingest_mode,report_token,is_active) VALUES (?,?,?,'central',?,1)",
    ).run(tenant, `route-${tenant}.example.invalid`, before, "d".repeat(48));
    db.prepare(
      "INSERT INTO inbound_receiving_route_v2 (tenant_id,channel_id,receiving_domain,expected_mailbox_domains_json,approved_gateway_domains_json,updated_at) VALUES (?,?,?,?,'[]',?)",
    ).run(tenant, channel, `route-${tenant}.example.invalid`, '["mx.example.invalid"]', before);
  }
  db.prepare(
    "INSERT INTO inbound_channel_assessability (tenant_id,channel_id,status,assessed_at,reason) VALUES ('tenant-a',?,'assessable',?,NULL)",
  ).run(A, now);
  db.prepare(
    "INSERT INTO inbound_channel_assessability (tenant_id,channel_id,status,assessed_at,reason) VALUES ('tenant-a',?,'unavailable',?,'gateway-in-path')",
  ).run(B, now);
  db.prepare(
    "INSERT INTO inbound_channel_assessability (tenant_id,channel_id,status,assessed_at,reason) VALUES ('tenant-b',?,'assessable',?,NULL)",
  ).run(C, now);
  for (const tenant of ["tenant-a", "tenant-b"])
    db.prepare(
      "INSERT INTO correspondent (tenant_id,sender_domain,first_seen_at,last_seen_at,observed_count) VALUES (?,'sender.example.invalid',?,?,1)",
    ).run(tenant, before, now);
  return db;
}
function adapter(db: DatabaseSync): TenantDatabase {
  return {
    prepare(sql: string) {
      return {
        bind(...params: SQLInputValue[]) {
          const statement = db.prepare(sql);
          return {
            first: async () => statement.get(...params) ?? null,
            all: async () => ({ results: statement.all(...params) }),
            run: async () => statement.run(...params),
          };
        },
      };
    },
  } as unknown as TenantDatabase;
}
function insert(
  db: DatabaseSync,
  tenant: string,
  id: string,
  channel: string | null,
  quality: string | null,
  result: string,
  dimensions = JSON.stringify({ arcAuthenticationResults: [], arcSeals: [], listIdDomains: [] }),
) {
  db.prepare(`INSERT INTO inbound_evidence (tenant_id,evidence_id,correspondent_sender_domain,received_at,classification,dimensions_json,verdicts_json,verdict_provenance,receiving_channel_id,quality_status)
    VALUES (?,?,'sender.example.invalid',?,'dual-delivery',?,?,'unverified-channel',?,?)`).run(
    tenant,
    id,
    now,
    dimensions,
    JSON.stringify([{ method: "dmarc", result }]),
    channel,
    quality,
  );
}
describe("per-channel inbound read model", () => {
  it("sums only definite eligible observations and fails closed after a route update", async () => {
    const db = fixture();
    try {
      insert(db, "tenant-a", "pass", A, "assessable", "pass");
      insert(db, "tenant-a", "fail", A, "assessable", "fail");
      insert(db, "tenant-a", "b-pass", B, "unavailable", "pass");
      insert(db, "tenant-a", "legacy", null, null, "pass");
      insert(db, "tenant-a", "legacy-channel", A, null, "pass");
      insert(db, "tenant-a", "bad-dimensions", A, "assessable", "pass", "[]");
      insert(db, "tenant-a", "missing-dimensions", A, "assessable", "pass", "{}");
      insert(db, "tenant-a", "none", A, "assessable", "none");
      insert(
        db,
        "tenant-a",
        "forward",
        A,
        "assessable",
        "pass",
        JSON.stringify({ arcSeals: ["seal"] }),
      );
      insert(
        db,
        "tenant-a",
        "list",
        A,
        "assessable",
        "pass",
        JSON.stringify({ listIdDomains: ["list.example.invalid"] }),
      );
      insert(db, "tenant-a", "skipped", A, "not-assessable", "pass");
      insert(db, "tenant-b", "other", C, "assessable", "pass");
      expect(await loadInboundQuality(adapter(db), "tenant-a")).toMatchObject({
        status: "partial",
        eligiblePass: 1,
        eligibleFail: 1,
        excludedCount: 9,
        eligibleObservationRate: 0.5,
        tenantScore: null,
      });
      expect(await loadInboundQuality(adapter(db), "tenant-b")).toMatchObject({
        status: "assessable",
        eligiblePass: 1,
        excludedCount: 0,
        tenantScore: 1,
      });
      db.prepare(
        "UPDATE inbound_receiving_route_v2 SET updated_at = ? WHERE tenant_id = 'tenant-a' AND channel_id = ?",
      ).run("2026-09-09T02:00:00.000Z", A);
      expect(await loadInboundQuality(adapter(db), "tenant-a")).toMatchObject({
        status: "unavailable",
        eligiblePass: 0,
        eligibleFail: 0,
        excludedCount: 11,
        eligibleObservationRate: null,
        tenantScore: null,
      });
    } finally {
      db.close();
    }
  });
});
