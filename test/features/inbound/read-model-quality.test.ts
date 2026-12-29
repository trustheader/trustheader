import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { handle as handleCorrespondents } from "../../../src/api/modules/inbound-correspondents";
import { createD1InboundSignalsRepository } from "../../../src/api/modules/inbound-signals";
// @ts-expect-error The client component is intentionally authored as JSX.
import { InboundVerdictQualityBanner } from "../../../src/client/inbound-coverage.jsx";
// @ts-expect-error The client loader is intentionally authored as JSX.
import { loadInboundCorrespondents } from "../../../src/client/inbound.jsx";
import type { TenantDatabase } from "../../../src/data/tenant";
import { loadInboundQuality } from "../../../src/features/inbound/read-model-quality";
import { createD1SourceDatabase } from "../../../src/features/sources/repository";
import { migratedDatabase } from "../../support/migrated-database";

const A = "a".repeat(32);
const B = "b".repeat(32);
const C = "c".repeat(32);
const before = "2026-09-09T00:00:00.000Z";
const now = "2026-09-09T01:00:00.000Z";
function fixture() {
  const db = migratedDatabase();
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
function adapter(db: DatabaseSync, afterRead?: (sql: string) => void): TenantDatabase {
  return {
    prepare(sql: string) {
      return {
        bind(...params: SQLInputValue[]) {
          const statement = db.prepare(sql);
          return {
            first: async () => {
              const row = statement.get(...params) ?? null;
              afterRead?.(sql);
              return row;
            },
            all: async () => {
              const results = statement.all(...params);
              afterRead?.(sql);
              return { results };
            },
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
function correspondentsResponse(database: TenantDatabase, qualityDatabase = database) {
  return handleCorrespondents(
    new Request("https://dashboard.example.invalid/api/v1/inbound/correspondents", {
      headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
    }),
    {
      accessEnvironment: {
        ACCESS_TEAM_DOMAIN: "https://example-team.cloudflareaccess.com",
        ACCESS_POLICY_AUD: "a".repeat(32),
      },
      accessVerification: { verifyToken: async () => ({ sub: "operator" }) },
      tenantId: "tenant-b",
      reports: { listReports: async () => [], findReport: async () => null },
      sourceSurfaces: createD1SourceDatabase(database as D1Database),
      inboundSignals: createD1InboundSignalsRepository(qualityDatabase),
    },
  );
}

describe("per-channel inbound read model", () => {
  it("returns consistent quality when a route changes during a correspondents read", async () => {
    const db = fixture();
    try {
      insert(db, "tenant-b", "pass", C, "assessable", "pass");
      const database = adapter(db);
      let updated = false;
      const qualityDatabase = adapter(db, (sql) => {
        if (updated || !sql.includes("inbound_channel_assessability")) return;
        // Commit after SQLite has read the assessment but before the result returns to the API.
        db.prepare(
          "UPDATE inbound_receiving_route_v2 SET updated_at=? WHERE tenant_id='tenant-b' AND channel_id=?",
        ).run("2026-09-09T02:00:00.000Z", C);
        updated = true;
      });

      const response = await correspondentsResponse(database, qualityDatabase);
      expect(updated).toBe(true);
      expect(response?.status).toBe(200);
      const { quality } = await loadInboundCorrespondents(async () => response);
      expect(quality).toMatchObject({
        status: "assessable",
        channels: [{ channelId: C, status: "assessable", assessedAt: now }],
        eligiblePass: 1,
        eligibleFail: 0,
        excludedCount: 0,
        tenantScore: 1,
      });
      expect(quality).not.toHaveProperty("omittedChannelCount");

      const next = await correspondentsResponse(database);
      const after = await loadInboundCorrespondents(async () => next);
      expect(after.quality).toMatchObject({
        status: "unavailable",
        channels: [
          {
            channelId: C,
            status: "unavailable",
            assessedAt: null,
            reason: "receiving-route-unavailable",
          },
        ],
        eligiblePass: 0,
        eligibleFail: 0,
        excludedCount: 1,
        tenantScore: null,
      });
    } finally {
      db.close();
    }
  });

  it("accepts the capped channel 101 API response through the correspondents client", async () => {
    const db = fixture();
    try {
      // The existing channel C sorts after all 100 numbered channels.
      db.exec(`
        WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<100)
        INSERT INTO inbound_channel_v2 (
          tenant_id,channel_id,opt_in_state,address_token,provider_path,receipt_verification_state,enabled_at,updated_at
        )
        SELECT tenant_id,printf('%032x',n),'enabled',printf('%048x',n),provider_path,
               receipt_verification_state,enabled_at,updated_at
        FROM inbound_channel_v2 CROSS JOIN ids WHERE tenant_id='tenant-b';
        INSERT INTO inbound_receiving_route_v2
          (tenant_id,channel_id,receiving_domain,expected_mailbox_domains_json,approved_gateway_domains_json,updated_at)
        SELECT c.tenant_id,c.channel_id,r.receiving_domain,r.expected_mailbox_domains_json,
               r.approved_gateway_domains_json,r.updated_at
        FROM inbound_channel_v2 c JOIN inbound_receiving_route_v2 r ON r.tenant_id=c.tenant_id
        WHERE c.tenant_id='tenant-b' AND c.channel_id<>r.channel_id;
        INSERT INTO inbound_channel_assessability (tenant_id,channel_id,status,assessed_at)
        SELECT tenant_id,channel_id,'assessable',updated_at FROM inbound_channel_v2
        WHERE tenant_id='tenant-b' AND channel_id LIKE '0%';
      `);
      insert(db, "tenant-b", "pass", "1".padStart(32, "0"), "assessable", "pass");
      insert(db, "tenant-b", "fail", C, "assessable", "fail");
      const quality = await loadInboundQuality(adapter(db), "tenant-b");
      expect(quality.channels).toHaveLength(100);
      expect.soft(quality).toMatchObject({
        status: "assessable",
        eligiblePass: 1,
        eligibleFail: 1,
        excludedCount: 0,
        tenantScore: 0.5,
      });

      db.prepare(
        "UPDATE inbound_receiving_route_v2 SET updated_at=? WHERE tenant_id='tenant-b' AND channel_id=?",
      ).run("2026-09-09T02:00:00.000Z", C);
      const response = await correspondentsResponse(adapter(db));
      expect(response?.status).toBe(200);
      await expect(response?.clone().json()).resolves.toMatchObject({
        data: {
          quality: {
            status: "partial",
            eligiblePass: 1,
            eligibleFail: 0,
            excludedCount: 1,
            tenantScore: null,
          },
        },
      });

      const data = await loadInboundCorrespondents(async () => response);
      expect(data.quality.omittedChannelCount).toBe(1);
      expect(data.quality.channels).toHaveLength(100);
      expect(data.quality.channels.map(({ status }: { status: string }) => status)).toEqual(
        Array(100).fill("assessable"),
      );
      const banner = renderToStaticMarkup(
        createElement(InboundVerdictQualityBanner, { quality: data.quality }),
      );
      expect(banner).toContain('data-inbound-verdict-quality="partial"');
      expect(banner).toContain("Showing details for 100 of 101 enabled receiving channels.");
      expect(banner).toContain("Tenant score: unavailable");
    } finally {
      db.close();
    }
  });

  it("counts older failures and exclusions beyond the newest 2,000 passes", async () => {
    const db = fixture();
    try {
      insert(db, "tenant-b", "excluded", C, null, "pass");
      for (let i = 0; i < 2000; i++) {
        insert(db, "tenant-b", "fail-" + i, C, "assessable", "fail");
        insert(db, "tenant-b", "pass-" + i, C, "assessable", "pass");
      }
      db.prepare(
        "UPDATE inbound_evidence SET received_at = ? WHERE evidence_id NOT LIKE 'pass-%'",
      ).run(before);
      expect(await loadInboundQuality(adapter(db), "tenant-b")).toMatchObject({
        eligiblePass: 2000,
        eligibleFail: 2000,
        excludedCount: 1,
        tenantScore: 0.5,
      });
    } finally {
      db.close();
    }
  });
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
