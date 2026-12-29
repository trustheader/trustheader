import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { TenantDatabase } from "../../../src/data/tenant";
import {
  assessInboundEvidence,
  createD1InboundAssessabilityStore,
  persistInboundNotAssessableMessage,
} from "../../../src/features/inbound/verdict-quality";
import { migratedDatabase } from "../../support/migrated-database";

const A = "a".repeat(32);
const B = "b".repeat(32);
const T = "2026-09-09T01:00:00.000Z";
const earlier = "2026-09-09T00:00:00.000Z";

function fixture() {
  const db = migratedDatabase();
  db.exec(`INSERT INTO tenant (tenant_id,name,created_at) VALUES ('tenant-a','Synthetic A','${earlier}'),('tenant-b','Synthetic B','${earlier}');
    INSERT INTO inbound_channel_v2 (tenant_id,channel_id,opt_in_state,address_token,provider_path,receipt_verification_state,enabled_at,updated_at)
      VALUES ('tenant-a','${A}','enabled','${"a".repeat(48)}','microsoft-365','unverified','${earlier}','${earlier}'),
             ('tenant-a','${B}','enabled','${"b".repeat(48)}','microsoft-365','unverified','${earlier}','${earlier}'),
             ('tenant-b','${"c".repeat(32)}','enabled','${"c".repeat(48)}','microsoft-365','unverified','${earlier}','${earlier}');
    INSERT INTO monitored_domain (tenant_id,domain,added_at,ingest_mode,report_token,is_active)
      VALUES ('tenant-a','route.example.invalid','${earlier}','central','${"d".repeat(48)}',1);
    INSERT INTO inbound_receiving_route_v2 (tenant_id,channel_id,receiving_domain,expected_mailbox_domains_json,approved_gateway_domains_json,updated_at)
      VALUES ('tenant-a','${A}','route.example.invalid','["mx.example.invalid"]','[]','${earlier}'),
             ('tenant-a','${B}','route.example.invalid','["mx.example.invalid"]','[]','${earlier}');`);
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
const good = assessInboundEvidence({
  mxObservation: { hosts: ["mx.example.invalid"], expectedMailboxDomains: ["mx.example.invalid"] },
  headers: { authenticationResults: ["mx.example.invalid; dmarc=pass"] },
});
const bad = assessInboundEvidence({});

describe("applied per-channel assessability schema", () => {
  it("ignores tenant-wide and historical evidence when reading each current route", async () => {
    const db = fixture();
    try {
      const store = createD1InboundAssessabilityStore(adapter(db));
      await store.save("tenant-a", good, T, null);
      db.exec(`INSERT INTO correspondent (tenant_id,sender_domain,first_seen_at,last_seen_at,observed_count) VALUES ('tenant-a','source.invalid','${T}','${T}',1);
        INSERT INTO inbound_evidence (tenant_id,evidence_id,correspondent_sender_domain,received_at,classification,dimensions_json,verdicts_json,verdict_provenance)
          VALUES ('tenant-a','historic','source.invalid','${T}','dual-delivery','{}','[]','unverified-channel');`);
      for (const id of [A, B]) {
        await expect(store.loadChannel("tenant-a", id)).resolves.toMatchObject({
          status: "unavailable",
          reason: "unattributed-inbound-message",
        });
      }
      await store.save("tenant-a", good, T, A);
      await expect(store.loadChannel("tenant-a", A)).resolves.toMatchObject({
        status: "assessable",
        reason: null,
      });
      await expect(store.loadChannel("tenant-a", B)).resolves.toMatchObject({
        status: "unavailable",
        reason: "unattributed-inbound-message",
      });
      db.exec(
        "UPDATE inbound_channel_v2 SET opt_in_state = 'disabled' WHERE tenant_id = 'tenant-a'",
      );
      await expect(store.loadChannel("tenant-a", A)).resolves.toMatchObject({
        status: "unavailable",
        reason: "receiving-route-unavailable",
      });
    } finally {
      db.close();
    }
  });
  it("isolates two channels and rejects old and equal-time optimistic writes", async () => {
    const db = fixture();
    try {
      const store = createD1InboundAssessabilityStore(adapter(db));
      await store.save("tenant-a", good, T, A);
      await store.save("tenant-a", bad, T, B);
      await store.save("tenant-a", good, earlier, B);
      await store.save("tenant-a", good, T, B);
      await store.save("tenant-a", bad, T, A);
      expect(await store.loadChannel("tenant-a", A)).toMatchObject({ status: "unavailable" });
      expect(await store.loadChannel("tenant-a", B)).toMatchObject({ status: "unavailable" });
      expect(db.prepare("SELECT COUNT(*) AS n FROM inbound_channel_assessability").get()).toEqual({
        n: 2,
      });
      await store.save("tenant-a", good, "2026-09-09T02:00:00.000Z", A);
      expect(await store.loadChannel("tenant-a", A)).toMatchObject({ status: "assessable" });
      expect(await store.loadChannel("tenant-a", B)).toMatchObject({ status: "unavailable" });
      db.prepare(
        "UPDATE inbound_receiving_route_v2 SET updated_at = ? WHERE tenant_id = ? AND channel_id = ?",
      ).run("2026-09-09T03:00:00.000Z", "tenant-a", A);
      expect(await store.loadChannel("tenant-a", A)).toMatchObject({ status: "unavailable" });
      db.prepare(
        "UPDATE inbound_channel_v2 SET opt_in_state = 'disabled' WHERE tenant_id = 'tenant-a' AND channel_id = ?",
      ).run(B);
      expect(await store.loadChannel("tenant-a", B)).toMatchObject({ status: "unavailable" });
      await store.save("tenant-a", good, "2026-09-09T04:00:00.000Z", null);
      await persistInboundNotAssessableMessage(
        {
          kind: "inbound-not-assessable",
          tenantId: "tenant-a",
          receiptId: "dlq",
          receivingChannelId: A,
          receivedAt: "2026-09-09T05:00:00.000Z",
          reason: "no-evaluable-evidence",
        },
        store,
      );
      expect(db.prepare("SELECT COUNT(*) AS n FROM inbound_channel_assessability").get()).toEqual({
        n: 2,
      });
      expect(
        db
          .prepare("SELECT assessed_at FROM inbound_channel_assessability WHERE channel_id = ?")
          .get(A),
      ).toEqual({ assessed_at: "2026-09-09T02:00:00.000Z" });
    } finally {
      db.close();
    }
  });
  it("rejects cross-tenant signal identity and keeps historical quality NULL", () => {
    const db = fixture();
    try {
      db.exec(`INSERT INTO correspondent (tenant_id,sender_domain,first_seen_at,last_seen_at,observed_count) VALUES ('tenant-a','source.invalid','${T}','${T}',1);
        INSERT INTO inbound_evidence (tenant_id,evidence_id,correspondent_sender_domain,received_at,classification,dimensions_json,verdicts_json,verdict_provenance)
          VALUES ('tenant-a','historic','source.invalid','${T}','dual-delivery','{}','[]','unverified-channel');
        INSERT INTO inbound_signal (tenant_id,signal_id,kind,subject_correspondent_domain,evidence_json,observed_at,dedupe_key)
          VALUES ('tenant-a','historic','not-assessable','source.invalid','{}','${T}','historic');`);
      expect(
        db
          .prepare(
            "SELECT receiving_channel_id,quality_status,quality_reason FROM inbound_evidence WHERE evidence_id = 'historic'",
          )
          .get(),
      ).toEqual({ receiving_channel_id: null, quality_status: null, quality_reason: null });
      expect(
        db
          .prepare(
            "SELECT receiving_channel_id,quality_status FROM inbound_signal WHERE signal_id = 'historic'",
          )
          .get(),
      ).toEqual({ receiving_channel_id: null, quality_status: null });
      expect(() =>
        db
          .prepare(
            "UPDATE inbound_signal SET receiving_channel_id = ? WHERE tenant_id = 'tenant-a'",
          )
          .run("c".repeat(32)),
      ).toThrow();
      expect(() =>
        db
          .prepare(
            "INSERT INTO inbound_channel_assessability (tenant_id,channel_id,status,assessed_at) VALUES ('tenant-a',?,'assessable',?)",
          )
          .run("c".repeat(32), T),
      ).toThrow();
    } finally {
      db.close();
    }
  });
});
