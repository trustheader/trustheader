import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createProcessorHandler,
  resolveTrustedInboundMxObservation,
} from "../../src/workers/processor";
import { createD1InboundChannelStore } from "../../src/features/inbound/channel";
import { assessInboundEvidence } from "../../src/features/inbound/verdict-quality";
import { createD1DomainSnapshotStore } from "../../src/data/domain-snapshots";
import type { InboundCopyMessage } from "../../src/ingest/inbound/types";

const A = "a".repeat(32);
const B = "b".repeat(32);
const T = new Date().toISOString();

function fixture() {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations")
    .filter((name) => /^\d+.*\.sql$/u.test(name))
    .sort()) {
    db.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  db.exec(`INSERT INTO tenant (tenant_id,name,created_at) VALUES ('tenant-a','Synthetic','${T}');
    INSERT INTO monitored_domain (tenant_id,domain,added_at,ingest_mode,report_token,is_active)
      VALUES ('tenant-a','route.example.invalid','${T}','central','${"d".repeat(48)}',1),
             ('tenant-a','other.example.invalid','${T}','central','${"e".repeat(48)}',1);
    INSERT INTO inbound_channel_v2 (tenant_id,channel_id,opt_in_state,address_token,provider_path,receipt_verification_state,enabled_at,updated_at)
      VALUES ('tenant-a','${A}','enabled','${"a".repeat(48)}','microsoft-365','unverified','${T}','${T}'),
             ('tenant-a','${B}','enabled','${"b".repeat(48)}','microsoft-365','unverified','${T}','${T}');
    INSERT INTO inbound_receiving_route_v2 (tenant_id,channel_id,receiving_domain,expected_mailbox_domains_json,approved_gateway_domains_json,updated_at)
      VALUES ('tenant-a','${A}','route.example.invalid','["mx.mailbox.invalid"]','[]','${T}'),
             ('tenant-a','${B}','other.example.invalid','["mx.mailbox.invalid"]','[]','${T}');
    INSERT INTO domain_dns_snapshot (tenant_id,id,domain,observed_at,trigger)
      VALUES ('tenant-a','snapshot-a','route.example.invalid','${T}','scheduled');
    INSERT INTO domain_dns_snapshot_record (tenant_id,snapshot_id,record_kind,lookup_name,record_type,selector_key,answer_index,state,value,preference,error_code)
      VALUES ('tenant-a','snapshot-a','mx','route.example.invalid','MX','',0,'present','10 synthetic.mail.protection.outlook.com.',10,NULL);`);
  const binding = {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      let values: SQLInputValue[] = [];
      const prepared = {
        bind(...params: SQLInputValue[]) {
          values = params;
          return prepared;
        },
        first: async () => statement.get(...values) ?? null,
        all: async () => ({ results: statement.all(...values) }),
        run: async () => statement.run(...values),
      };
      return prepared;
    },
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      for (const statement of statements) await statement.run();
      return [];
    },
  } as unknown as D1Database;
  return { db, binding };
}

function copy(
  channel: string,
  receipt: string,
  authenticationResults: string[],
): InboundCopyMessage {
  return {
    kind: "inbound-copy",
    receiptId: receipt,
    tenantId: "tenant-a",
    receivingChannelId: channel,
    correspondent: { senderDomain: "source.invalid" },
    receivedAt: T,
    classification: "dual-delivery",
    headers: {
      senderDomain: "source.invalid",
      recipientDomains: ["route.example.invalid"],
      authenticationResults,
      receivedSpf: [],
      arcAuthenticationResults: [],
      arcSeals: [],
      listIdDomains: [],
    },
    authenticationEvidencePolicy: "rfc8617-arc",
    verdictProvenance: "unverified-channel",
  };
}

afterEach(() => vi.restoreAllMocks());

describe("processor per-channel Queue quality", () => {
  it("retains A's eligible event when B is unavailable and a later singleton write wins", async () => {
    const { db, binding } = fixture();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("enrichment offline"))),
    );
    const handler = createProcessorHandler();
    const env = {
      DB: binding,
      CACHE: { get: () => Promise.resolve(null) },
      ARCHIVE: {},
      ANALYTICS: { writeDataPoint: vi.fn() },
      REPORTING_DOMAIN: "reports.example.invalid",
      DNS_RESOLVER_PRIMARY: "https://resolver.example.invalid/dns-query",
      DNS_RESOLVER_SECONDARY: "https://resolver2.example.invalid/dns-query",
      MAX_RAW_REPORT_BYTES: "1048576",
      MAX_DECOMPRESSED_BYTES: "4194304",
    } as unknown as Cloudflare.ProcessorEnv;
    async function deliver(body: unknown, queue = "ingest") {
      const ack = vi.fn();
      const retry = vi.fn();
      await handler.queue(
        {
          queue,
          messages: [
            { id: crypto.randomUUID(), timestamp: new Date(T), body, attempts: 1, ack, retry },
          ],
          ackAll: vi.fn(),
          retryAll: vi.fn(),
        } as never,
        env,
      );
      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
    }
    try {
      const observation = await resolveTrustedInboundMxObservation(
        "tenant-a",
        A,
        createD1InboundChannelStore(binding),
        createD1DomainSnapshotStore(binding),
      );
      expect(observation).toMatchObject({
        status: "available",
        hosts: ["synthetic.mail.protection.outlook.com"],
        expectedMailboxDomains: ["mail.protection.outlook.com"],
      });
      expect(
        assessInboundEvidence({
          trustedMxObservation: observation,
          headers: { authenticationResults: ["synthetic.mail.protection.outlook.com; dmarc=pass"] },
        }).status,
      ).toBe("assessable");
      await deliver(copy(A, "receipt-a", ["synthetic.mail.protection.outlook.com; dmarc=pass"]));
      await deliver(copy(B, "receipt-b", []));
      expect(
        db
          .prepare(
            "SELECT channel_id,status FROM inbound_channel_assessability ORDER BY channel_id",
          )
          .all(),
      ).toEqual([
        { channel_id: A, status: "assessable" },
        { channel_id: B, status: "unavailable" },
      ]);
      expect(
        db
          .prepare(
            "SELECT receiving_channel_id,quality_status FROM inbound_evidence ORDER BY evidence_id",
          )
          .all(),
      ).toEqual([
        { receiving_channel_id: A, quality_status: "assessable" },
        { receiving_channel_id: B, quality_status: "unavailable" },
      ]);
      expect(
        db.prepare("SELECT status FROM inbound_assessability WHERE tenant_id = 'tenant-a'").get(),
      ).toEqual({ status: "unavailable" });
      await deliver(
        {
          kind: "inbound-not-assessable",
          tenantId: "tenant-a",
          receiptId: "dlq",
          receivingChannelId: A,
          receivedAt: T,
          reason: "no-evaluable-evidence",
        },
        "ingest-dlq",
      );
      expect(
        db.prepare("SELECT status FROM inbound_channel_assessability WHERE channel_id = ?").get(A),
      ).toEqual({ status: "assessable" });
    } finally {
      vi.unstubAllGlobals();
      db.close();
    }
  });
});
