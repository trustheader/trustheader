import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import type { TenantDatabase } from "../../src/data/tenant";
import { encodeOffsetCursor, type PaginatedPage } from "../../src/mcp/protocol";
import { createInIsolateRateLimiter } from "../../src/mcp/security";
import { handleMcpRequest, type McpAuditSink } from "../../src/workers/mcp";
import { loadMigrations } from "../support/migrated-database";

const TOKEN = "test-d1-mcp-token-with-entropy";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const NOW = new Date("2026-08-19T12:00:00.000Z");
const REPORT_TOKEN_A = "1".repeat(48);
const REPORT_TOKEN_A2 = "2".repeat(48);
const REPORT_TOKEN_B = "3".repeat(48);

describe("MCP Worker end-to-end against applied D1 schema", () => {
  it("executes all read-only tools and resources with strict tenant isolation and pagination", async () => {
    const { sqlite, db } = createAppliedSqliteDatabase();
    try {
      seedDatabase(sqlite);

      const { call, callTool } = createClient(db);

      // 1. Paginated list_domains
      const domainsPage1 = await callTool("list_domains", { limit: 1 });
      expect(domainsPage1).toMatchObject({ totalCount: 2, truncated: true });
      expect((domainsPage1.items as unknown[]).length).toBe(1);
      const domainsPage2 = await callTool("list_domains", {
        limit: 1,
        cursor: domainsPage1.nextCursor,
      });
      expect(domainsPage2).toMatchObject({ totalCount: 2, truncated: false, nextCursor: null });

      // 2. get_overview + resource
      const overview = await callTool("get_overview");
      expect(overview).toMatchObject({ monitoredDomains: 2, messageVolume: 25 });
      const overviewResource = await call("resources/read", { uri: "trustheader://overview" });
      expect(JSON.parse(overviewResource.result.contents?.[0]?.text ?? "{}")).toMatchObject({
        monitoredDomains: 2,
      });

      // 3. get_domain_posture + resource
      const posture = await callTool("get_domain_posture", {
        policyDomain: "alpha.example.invalid",
      });
      expect(posture).toMatchObject({
        found: true,
        policyDomain: "alpha.example.invalid",
        posture: {
          domain: "alpha.example.invalid",
          hostedMtaSts: { status: "absent" },
          hostedBimi: { configured: false },
        },
      });
      const postureResource = await call("resources/read", {
        uri: "trustheader://domains/alpha.example.invalid/posture",
      });
      expect(JSON.parse(postureResource.result.contents?.[0]?.text ?? "{}")).toMatchObject({
        domain: "alpha.example.invalid",
      });

      // 4. list_reports + get_report_detail (aggregate)
      const reports = await callTool("list_reports", { policyDomain: "alpha.example.invalid" });
      expect(reports).toMatchObject({ totalCount: 1, truncated: false });
      const reportDetail = await callTool("get_report_detail", { reportId: 1 });
      expect(reportDetail).toMatchObject({
        found: true,
        report: {
          alignmentBreakdown: { totalMessages: 25, compliantMessages: 20, failedMessages: 5 },
          rows: { totalCount: 2, truncated: false },
        },
      });

      // 5. get_source_detail
      const sourceDetail = await callTool("get_source_detail", { sourceIp: "198.51.100.10" });
      expect(sourceDetail).toMatchObject({
        found: true,
        source: { kind: "ip", ip: "198.51.100.10", asn: 64500 },
      });

      // 6. list_assessments + get_assessment_findings (with bounded observed/expected/detail)
      const assessments = await callTool("list_assessments", {
        policyDomain: "alpha.example.invalid",
      });
      expect(assessments).toMatchObject({ totalCount: 1 });
      const findings = await callTool("get_assessment_findings", { runId: 1 });
      expect(findings).toMatchObject({
        totalCount: 1,
        items: [
          {
            checkId: "dmarc-policy",
            observed: "v=DMARC1; p=none",
            expected: "v=DMARC1; p=reject",
            detail: "Policy is monitoring only.",
          },
        ],
      });

      // 7. list_alert_history (with detail)
      const alerts = await callTool("list_alert_history", {
        policyDomain: "alpha.example.invalid",
      });
      expect(alerts).toMatchObject({
        totalCount: 1,
        items: [{ detail: "Policy drifted to none." }],
      });

      // 8. get_rollout_readiness
      const rollout = await callTool("get_rollout_readiness", {
        policyDomain: "alpha.example.invalid",
      });
      expect(rollout).toMatchObject({ found: true, policyDomain: "alpha.example.invalid" });

      // 9. list_incidents + get_incident
      const incidents = await callTool("list_incidents");
      expect(incidents).toMatchObject({ totalCount: 1 });
      const incident = await callTool("get_incident", { incidentId: "inc-a-1" });
      expect(incident).toMatchObject({
        found: true,
        incident: { incidentId: "inc-a-1", status: "open" },
      });

      // 10. get_tls_health
      const tls = await callTool("get_tls_health", {
        policyDomain: "alpha.example.invalid",
        days: 30,
      });
      expect(tls).toMatchObject({
        policyDomain: "alpha.example.invalid",
        totals: { successfulSessions: 0, failedSessions: 0 },
      });

      // 11. get_ingest_diagnostics
      const diagnostics = await callTool("get_ingest_diagnostics");
      expect(diagnostics).toMatchObject({
        window: { days: 30 },
        pipelineQuiet: { status: "not-configured" },
      });

      // 12. list_pending_changes
      const pending = await callTool("list_pending_changes");
      expect(pending).toMatchObject({ totalCount: 1 });

      // 13. search_posture
      const search = await callTool("search_posture", { query: "alpha" });
      expect(search).toMatchObject({ query: "alpha" });
      expect((search.totalResults as number) >= 1).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it.each([false, true])(
    "reports list_incidents window coverage (older match: %s)",
    async (hasOlderMatch) => {
      const { sqlite, db } = createAppliedSqliteDatabase();
      try {
        const sourceIp = "203.0.113.5";
        const recent = "2026-08-19T01:00:00Z";
        sqlite
          .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
          .run(TENANT_A, "Tenant A", recent);
        sqlite
          .prepare("INSERT INTO source (tenant_id, ip, first_seen, last_seen) VALUES (?, ?, ?, ?)")
          .run(TENANT_A, sourceIp, "2026-08-18T01:00:00Z", recent);
        const insert = sqlite.prepare(`INSERT INTO spoof_incident
          (tenant_id, incident_id, source_ip, source_network, status, opened_at,
           last_observed_at, updated_at, updated_by)
          VALUES (?1, ?2, ?3, '203.0.113.0/24', ?4, ?5, ?5, ?5, 'processor')`);
        for (let index = 0; index < 200; index++) {
          const id = `inc-${String(index).padStart(3, "0")}`;
          const status = index === 0 || index === 199 ? "open" : "investigating";
          insert.run(TENANT_A, id, sourceIp, status, recent);
        }
        if (hasOlderMatch) {
          insert.run(TENANT_A, "inc-older", sourceIp, "resolved", "2026-08-18T01:00:00Z");
        }

        const { callTool } = createClient(db);
        // The resolved incident, if present, sits outside the window and cannot be paged to.
        expect(await callTool("list_incidents", { status: "resolved" })).toMatchObject({
          items: [],
          totalCount: hasOlderMatch ? null : 0,
          truncated: hasOlderMatch,
          nextCursor: null,
          windowTruncated: hasOlderMatch,
        });

        const first = await callTool("list_incidents", { status: "open", limit: 1 });
        expect(first).toMatchObject({
          items: [{ incidentId: "inc-000" }],
          totalCount: hasOlderMatch ? null : 2,
          truncated: true,
          nextCursor: expect.any(String),
          windowTruncated: hasOlderMatch,
        });
        expect(
          await callTool("list_incidents", { status: "open", limit: 1, cursor: first.nextCursor }),
        ).toMatchObject({
          items: [{ incidentId: "inc-199" }],
          totalCount: hasOlderMatch ? null : 2,
          truncated: hasOlderMatch,
          nextCursor: null,
          windowTruncated: hasOlderMatch,
        });
      } finally {
        sqlite.close();
      }
    },
  );

  it.each([false, true])(
    "weights visible overview groups with REPORTING_DOMAIN configured: %s",
    async (configured) => {
      const { sqlite, db } = createAppliedSqliteDatabase();
      try {
        seedDatabase(sqlite);
        const { callTool } = createClient(db, configured);
        sqlite.exec(`UPDATE dmarc_row SET source_ip='198.51.100.10' WHERE report_id=1;
        INSERT INTO dmarc_row (tenant_id,report_id,source_ip,count,disposition,dkim_evaluated,spf_evaluated,header_from)
        SELECT tenant_id,report_id,source_ip,count,disposition,dkim_evaluated,spf_evaluated,header_from FROM dmarc_row WHERE id=1`);
        for (const [weight, messageVolume, alignedPassRate] of [
          [0, 0, null],
          [7, 21, 66.67],
          [6_000_000_000_000_000, Number.MAX_SAFE_INTEGER, 66.67],
        ] as const) {
          sqlite.prepare("UPDATE dmarc_row SET count=? WHERE report_id=1").run(weight);
          const population = { messageVolume, alignedPassRate, sendingSources: 1 };
          expect(await callTool("get_overview")).toMatchObject({
            ...population,
            authenticityOrigins: { unassessed: population },
          });
        }
        sqlite.exec(`UPDATE report SET authenticity_confidence_score=0,authenticity_flagged=1,
        authenticity_excluded_by_default=1,authenticity_effective_disposition='exclude' WHERE id=1`);
        expect(await callTool("get_overview")).toMatchObject({
          messageVolume: 0,
          alignedPassRate: null,
          sendingSources: 0,
        });
      } finally {
        sqlite.close();
      }
    },
  );

  it("handles get_overview and get_domain_posture gracefully when REPORTING_DOMAIN is absent", async () => {
    const { sqlite, db } = createAppliedSqliteDatabase();
    try {
      seedDatabase(sqlite);
      const response = await handleMcpRequest(
        new Request("https://mcp.example.invalid/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            accept: "application/json",
            "content-type": "application/json",
            "mcp-protocol-version": "2025-11-25",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "get_overview", arguments: {} },
          }),
        }),
        { DB: db, DEFAULT_TENANT_ID: TENANT_A, MCP_AUTH_TOKEN: TOKEN },
        {
          now: () => NOW,
          auditSink: silentAuditSink(),
          rateLimit: { limiter: createInIsolateRateLimiter({ maxRequests: 1_000 }) },
        },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        result: { isError: boolean; content: readonly { text: string }[] };
      };
      expect(body.result.isError).toBe(false);
      expect(JSON.parse(body.result.content[0]?.text ?? "{}")).toMatchObject({
        monitoredDomains: 2,
        messageVolume: 25,
        undeliverableAlertRules: 1,
      });
    } finally {
      sqlite.close();
    }
  });

  it("paginates alert history past 100 rows using database offset without repeating cursors", async () => {
    const { sqlite, db } = createAppliedSqliteDatabase();
    try {
      seedDatabase(sqlite);
      // Seed 124 additional alerts for TENANT_A (total = 125 alerts).
      const insertEvent = sqlite.prepare(
        `INSERT INTO alert_event
           (id, tenant_id, alert_rule_id, domain, event_type, severity, detail, created_at, delivery_state)
         VALUES (?, ?, 500, 'alpha.example.invalid', 'policy-change', 'warn', ?, ?, 'delivered')`,
      );
      for (let i = 1; i <= 124; i += 1) {
        const minute = String(i % 60).padStart(2, "0");
        const hour = String(Math.floor(i / 60)).padStart(2, "0");
        insertEvent.run(
          500 + i,
          TENANT_A,
          `Alert event #${String(i)}`,
          `2026-08-19T${hour}:${minute}:00Z`,
        );
      }

      const { callTool } = createClient(db);
      const seenIds: number[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | null = null;
      let pages = 0;

      while (true) {
        pages += 1;
        expect(pages).toBeLessThanOrEqual(10);
        const args: Record<string, unknown> = {
          policyDomain: "alpha.example.invalid",
          limit: 50,
          ...(cursor === null ? {} : { cursor }),
        };
        const payload = (await callTool("list_alert_history", args)) as {
          items: readonly { eventId: number }[];
          totalCount: number;
          truncated: boolean;
          nextCursor: string | null;
        };
        expect(payload.totalCount).toBe(125);
        expect(payload.items).toHaveLength(pages === 3 ? 25 : 50);
        for (const item of payload.items) seenIds.push(item.eventId);
        if (!payload.truncated) {
          expect(payload.nextCursor).toBeNull();
          break;
        }
        expect(payload.nextCursor).not.toBeNull();
        expect(seenCursors.has(payload.nextCursor as string)).toBe(false);
        seenCursors.add(payload.nextCursor as string);
        cursor = payload.nextCursor;
      }

      expect(pages).toBe(3);
      expect(seenIds).toHaveLength(125);
      expect(new Set(seenIds).size).toBe(125);
    } finally {
      sqlite.close();
    }
  });

  it("pages all linked entities past 100 and retrieves the final one by key", async () => {
    const reads: number[] = [];
    const { sqlite, db } = createAppliedSqliteDatabase(reads);
    try {
      seedDatabase(sqlite);
      const insert = sqlite.prepare(
        "INSERT INTO source_entity (tenant_id,entity_key,name,attribution,weak) VALUES (?,?,?,'catalogue',0)",
      );
      const link = sqlite.prepare(
        "INSERT INTO source_entity_address (tenant_id,entity_key,source_ip) VALUES (?,?,?)",
      );
      for (let i = 1; i <= 101; i++) {
        const name = "Sender " + String(i).padStart(3, "0");
        const ip = "192.0.2." + i;
        insert.run(TENANT_A, name, name);
        sqlite
          .prepare("INSERT INTO source (tenant_id,ip,first_seen,last_seen) VALUES (?,?,?,?)")
          .run(TENANT_A, ip, NOW.toISOString(), NOW.toISOString());
        link.run(TENANT_A, name, ip);
      }
      insert.run(TENANT_A, "empty", "Empty");
      insert.run(TENANT_B, "Sender 101", "Foreign");
      link.run(TENANT_B, "Sender 101", "203.0.113.6");
      const { callTool } = createClient(db);
      const fourth = await callTool("list_sources", { limit: 25, cursor: encodeOffsetCursor(75) });
      expect(reads.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(26);
      expect(fourth).toMatchObject({
        totalCount: 101,
        truncated: true,
        nextCursor: encodeOffsetCursor(100),
      });
      expect(
        await callTool("list_sources", { limit: 25, cursor: fourth.nextCursor }),
      ).toMatchObject({
        totalCount: 101,
        truncated: false,
        nextCursor: null,
        items: [{ name: "Sender 101" }],
      });
      expect(await callTool("get_source_detail", { entityKey: "Sender 101" })).toMatchObject({
        found: true,
        source: { addresses: { totalCount: 1, items: [{ ip: "192.0.2.101" }] } },
      });
    } finally {
      sqlite.close();
    }
  });

  it("includes messages beyond address 1001 in summaries and pages the remaining IPs", async () => {
    const reads: number[] = [];
    const { sqlite, db } = createAppliedSqliteDatabase(reads);
    try {
      seedDatabase(sqlite);
      sqlite
        .prepare(
          "INSERT INTO source_entity (tenant_id,entity_key,name,attribution,weak) VALUES (?,'large','Large','catalogue',0)",
        )
        .run(TENANT_A);
      const insert = sqlite.prepare(
        "INSERT INTO source (tenant_id,ip,first_seen,last_seen) VALUES (?,?,?,?)",
      );
      const link = sqlite.prepare(
        "INSERT INTO source_entity_address (tenant_id,entity_key,source_ip) VALUES (?,'large',?)",
      );
      for (let i = 0; i < 1000; i++) {
        const ip = "2001:db8::" + (i + 1).toString(16);
        insert.run(TENANT_A, ip, NOW.toISOString(), NOW.toISOString());
        link.run(TENANT_A, ip);
      }
      link.run(TENANT_A, "198.51.100.10");
      sqlite
        .prepare("UPDATE dmarc_row SET source_ip='2001:db8::fff' WHERE tenant_id=? AND id=2")
        .run(TENANT_A);
      insert.run(TENANT_A, "2001:db8::fff", NOW.toISOString(), NOW.toISOString());
      link.run(TENANT_A, "2001:db8::fff");
      const { callTool } = createClient(db);
      const totals = { messageCount: 25, compliancePercent: 80 };
      const summary = await callTool("list_sources");
      expect(reads.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(2);
      expect(summary).toMatchObject({ totalCount: 1, items: [totals] });
      expect(
        await callTool("get_source_detail", {
          entityKey: "large",
          cursor: encodeOffsetCursor(1001),
          limit: 1,
        }),
      ).toMatchObject({
        found: true,
        source: {
          ...totals,
          addresses: {
            totalCount: 1002,
            truncated: false,
            nextCursor: null,
            items: [{ ip: "2001:db8::fff", messageCount: 5 }],
          },
        },
      });
    } finally {
      sqlite.close();
    }
  });

  it("retrieves older source observations after the first 100 in stable order", async () => {
    const { sqlite, db } = createAppliedSqliteDatabase();
    try {
      seedDatabase(sqlite);
      const sourceIp = "198.51.100.10";
      const insert = sqlite.prepare(
        `INSERT INTO dmarc_row
           (id, tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from)
         VALUES (?, ?, ?, ?, 1, 'none', 'pass', 'pass', 'alpha.example.invalid')`,
      );
      for (let id = 3; id <= 102; id++) insert.run(id, TENANT_A, 1, sourceIp);
      insert.run(103, TENANT_B, 2, sourceIp);
      const { callTool } = createClient(db);
      let cursor: string | null = null;
      const ids: number[] = [];
      for (let page = 0; page < 5; page++) {
        const result = (await callTool("get_source_detail", {
          sourceIp,
          limit: 25,
          ...(cursor === null ? {} : { cursor }),
        })) as { source: { observations: PaginatedPage<{ rowId: number }> } };
        const observations = result.source.observations;
        expect(observations.totalCount).toBe(101);
        expect(observations.truncated).toBe(page < 4);
        expect(observations.items).toHaveLength(page < 4 ? 25 : 1);
        ids.push(...observations.items.map((item) => item.rowId));
        cursor = observations.nextCursor;
        if (page < 4) expect(cursor).toBeTruthy();
      }
      expect(cursor).toBeNull();
      expect(ids).toEqual([...Array.from({ length: 100 }, (_, i) => 102 - i), 1]);
    } finally {
      sqlite.close();
    }
  });

  it("pages TLS report policies through failures beyond both former caps", async () => {
    const { sqlite, db } = createAppliedSqliteDatabase();
    try {
      seedDatabase(sqlite);
      sqlite
        .prepare(
          `INSERT INTO report
           (id, tenant_id, report_type, reporter_org, reporter_email, external_report_id, policy_domain,
            period_start, period_end, received_at, r2_key, schema_generation, raw_size, sha256,
            authenticity_envelope_from, record_count)
         SELECT 3, tenant_id, 'tlsrpt', reporter_org, reporter_email, 'tls-3', policy_domain,
                period_start, period_end, received_at, 'raw/3.json.gz', 'v1', 100, ?,
                authenticity_envelope_from, 51
         FROM report WHERE id = 1`,
        )
        .run("c".repeat(64));
      const insert = sqlite.prepare(
        `INSERT INTO tlsrpt_policy
           (id, tenant_id, report_id, policy_type, policy_domain, mx_host, success_count, failure_count)
         VALUES (?, ?, 3, 'sts', 'alpha.example.invalid', ?, 1, ?)`,
      );
      for (let id = 1; id <= 51; id++) {
        insert.run(
          id,
          TENANT_A,
          "mx" + String(id) + ".example.invalid",
          id === 21 || id === 51 ? id : 0,
        );
      }
      const { callTool } = createClient(db);
      let cursor: string | null = null;
      const failures: number[] = [];
      const hosts: string[] = [];
      for (let page = 0; page < 3; page++) {
        const result = (await callTool("get_report_detail", {
          reportId: 3,
          limit: 20,
          ...(cursor === null ? {} : { cursor }),
        })) as {
          report: { tlsPolicies: PaginatedPage<{ mxHost: string; failedSessions: number }> };
        };
        const policies = result.report.tlsPolicies;
        expect(policies.totalCount).toBe(51);
        expect(policies.truncated).toBe(page < 2);
        expect(policies.items).toHaveLength(page < 2 ? 20 : 11);
        for (const policy of policies.items) {
          hosts.push(policy.mxHost);
          if (policy.failedSessions) failures.push(policy.failedSessions);
        }
        cursor = policies.nextCursor;
        if (page < 2) expect(cursor).toBeTruthy();
      }
      expect(cursor).toBeNull();
      expect(hosts).toEqual(
        Array.from({ length: 51 }, (_, i) => "mx" + String(i + 1) + ".example.invalid"),
      );
      expect(failures).toEqual([21, 51]);
    } finally {
      sqlite.close();
    }
  });

  it("maps real assessForwarding verdict and signals on get_source_detail for a forwarded source", async () => {
    const { sqlite, db } = createAppliedSqliteDatabase();
    try {
      seedDatabase(sqlite);
      // Seed a forwarded source IP: DKIM pass, SPF fail across two reporting periods.
      sqlite
        .prepare(
          `INSERT INTO source
             (tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key, classification, first_seen, last_seen)
           VALUES (?, '198.51.100.42', 'fwd.example.invalid', 1, 64501, 'Forwarder Net', NULL, 'forwarder',
                   '2026-08-17T00:00:00Z', '2026-08-19T00:00:00Z')`,
        )
        .run(TENANT_A);
      const period2Start = Math.floor(Date.parse("2026-08-17T00:00:00Z") / 1_000);
      const period2End = Math.floor(Date.parse("2026-08-18T00:00:00Z") / 1_000);
      sqlite
        .prepare(
          `INSERT INTO report
             (id, tenant_id, report_type, reporter_org, reporter_email, external_report_id, policy_domain,
              period_start, period_end, received_at, r2_key, schema_generation, raw_size, sha256,
              authenticity_envelope_from, record_count)
           VALUES (10, ?, 'dmarc-aggregate', 'Receiver Org', 'r@receiver.example.invalid', 'rep-10',
                   'alpha.example.invalid', ?, ?, '2026-08-18T01:00:00Z', 'raw/10.xml.gz', 'v1', 100, ?,
                   'receiver.example.invalid', 1)`,
        )
        .run(TENANT_A, period2Start, period2End, "c".repeat(64));
      sqlite
        .prepare(
          `INSERT INTO dmarc_row
             (id, tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from)
           VALUES (10, ?, 1, '198.51.100.42', 15, 'none', 'pass', 'fail', 'alpha.example.invalid'),
                  (11, ?, 10, '198.51.100.42', 12, 'none', 'pass', 'fail', 'alpha.example.invalid')`,
        )
        .run(TENANT_A, TENANT_A);

      const { callTool } = createClient(db);
      const payload = (await callTool("get_source_detail", { sourceIp: "198.51.100.42" })) as {
        found: boolean;
        source: {
          forwarding: {
            label: string | null;
            likelyForwarded: boolean;
            confidence: string | null;
            signals: readonly string[];
            detail: string | null;
          };
        };
      };
      expect(payload.found).toBe(true);
      expect(payload.source).toMatchObject({ classification: "forwarder" });
      expect(payload.source.forwarding.likelyForwarded).toBe(true);
      expect(payload.source.forwarding.label).toBe("likely-forwarded");
      expect(payload.source.forwarding.signals.length).toBeGreaterThan(0);
      expect(payload.source.forwarding.confidence).toBe("medium");
      expect(payload.source.forwarding.signals.length).toBeLessThanOrEqual(10);
      for (const signal of payload.source.forwarding.signals) {
        expect(signal.length).toBeGreaterThan(0);
        expect(signal.length).toBeLessThanOrEqual(256);
      }
      expect(payload.source.forwarding.detail?.length).toBeLessThanOrEqual(256);
      expect(payload.source.forwarding.detail).toBeTruthy();
    } finally {
      sqlite.close();
    }
  });

  it("matches report browser confidence bands at the receipt score boundaries", async () => {
    const { sqlite, db } = createAppliedSqliteDatabase();
    try {
      seedDatabase(sqlite);
      const { callTool } = createClient(db);
      for (const [score, state] of [
        [55, "low"],
        [60, "medium"],
        [79, "medium"],
        [80, "high"],
      ] as const) {
        sqlite
          .prepare(`UPDATE report SET authenticity_spf_aligned=1,
          authenticity_provenance_source='operator-upload',
          authenticity_provenance_observed_at=received_at,
          authenticity_flagged=0,
          authenticity_excluded_by_default=0,
          authenticity_effective_disposition='include',
          authenticity_confidence_score=? WHERE id=1`)
          .run(score);
        expect(await callTool("get_report_detail", { reportId: 1 })).toMatchObject({
          report: { authenticity: { state, confidenceScore: score } },
        });
      }
    } finally {
      sqlite.close();
    }
  });

  it("keeps report-wide alignment weighted across large buckets", async () => {
    const { sqlite, db } = createAppliedSqliteDatabase();
    try {
      seedDatabase(sqlite);
      sqlite.exec(`UPDATE dmarc_row SET count=6000000000000000;
        INSERT INTO dmarc_row (tenant_id,report_id,source_ip,count,disposition,dkim_evaluated,spf_evaluated,header_from)
        SELECT tenant_id,report_id,source_ip,count,disposition,dkim_evaluated,spf_evaluated,header_from FROM dmarc_row WHERE id=1`);
      const { callTool } = createClient(db);
      expect(await callTool("get_report_detail", { reportId: 1, limit: 1 })).toMatchObject({
        report: {
          alignmentBreakdown: {
            totalMessages: Number.MAX_SAFE_INTEGER,
            compliantMessages: Number.MAX_SAFE_INTEGER,
            alignedPassRate: expect.closeTo(200 / 3),
          },
        },
      });
    } finally {
      sqlite.close();
    }
  });

  it("bounds message counts in report details and overview rollups", async () => {
    const { sqlite, db } = createAppliedSqliteDatabase();
    try {
      seedDatabase(sqlite);
      sqlite.exec(`UPDATE dmarc_row SET count=9223372036854775807;
        INSERT INTO dmarc_row (tenant_id,report_id,source_ip,count,disposition,dkim_evaluated,spf_evaluated,header_from)
        SELECT tenant_id,report_id,source_ip,1,disposition,dkim_evaluated,spf_evaluated,header_from FROM dmarc_row WHERE id=1`);
      const { callTool } = createClient(db, false);
      const max = Number.MAX_SAFE_INTEGER;
      expect(await callTool("get_report_detail", { reportId: 1, limit: 1 })).toMatchObject({
        report: {
          alignmentBreakdown: {
            totalMessages: max,
            compliantMessages: max,
            failedMessages: max,
            alignedPassRate: 50,
          },
          rows: { items: [{ count: max }] },
        },
      });
      expect(
        await callTool("get_rollout_readiness", { policyDomain: "alpha.example.invalid" }),
      ).toMatchObject({ found: true, policyDomain: "alpha.example.invalid" });
      expect(await callTool("get_overview")).toMatchObject({
        messageVolume: max,
        alignedPassRate: 50,
      });
    } finally {
      sqlite.close();
    }
  });

  it("computes report-wide alignmentBreakdown identically across paginated get_report_detail pages", async () => {
    const { sqlite, db } = createAppliedSqliteDatabase();
    try {
      seedDatabase(sqlite);
      // Report 1 has row 1 (count=20, pass/pass) and row 2 (count=5, fail/fail) => 25 total, 20 compliant, 5 failed, 80% alignedPassRate.
      const { callTool } = createClient(db);
      const fetchPage = async (cursor?: string) => {
        return (await callTool("get_report_detail", {
          reportId: 1,
          limit: 1,
          ...(cursor === undefined ? {} : { cursor }),
        })) as {
          report: {
            alignmentBreakdown: {
              totalMessages: number;
              compliantMessages: number;
              failedMessages: number;
              alignedPassRate: number | null;
            };
            rows: {
              items: readonly { rowId: number }[];
              totalCount: number;
              truncated: boolean;
              nextCursor: string | null;
            };
          };
        };
      };

      const page1 = await fetchPage();
      expect(page1.report.rows.items).toHaveLength(1);
      expect(page1.report.rows.totalCount).toBe(2);
      expect(page1.report.rows.truncated).toBe(true);
      expect(page1.report.rows.nextCursor).toBeTruthy();
      expect(page1.report.alignmentBreakdown).toMatchObject({
        totalMessages: 25,
        compliantMessages: 20,
        failedMessages: 5,
        alignedPassRate: 80,
      });

      const page2 = await fetchPage(page1.report.rows.nextCursor as string);
      expect(page2.report.rows.items).toHaveLength(1);
      expect(page1.report.rows.items[0]?.rowId).toBe(1);
      expect(page2.report.rows.items[0]?.rowId).toBe(2);
      expect(page2.report.rows.truncated).toBe(false);
      expect(page2.report.rows.nextCursor).toBeNull();
      expect(page2.report.alignmentBreakdown).toEqual(page1.report.alignmentBreakdown);
    } finally {
      sqlite.close();
    }
  });
});

function createClient(db: TenantDatabase, withReportingDomain = true) {
  const env = {
    DB: db,
    DEFAULT_TENANT_ID: TENANT_A,
    ...(withReportingDomain ? { REPORTING_DOMAIN: "reports.example.invalid" } : {}),
    MCP_AUTH_TOKEN: TOKEN,
  };

  const call = async (method: string, params?: unknown) => {
    const response = await handleMcpRequest(
      new Request("https://mcp.example.invalid/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          accept: "application/json",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          ...(params === undefined ? {} : { params }),
        }),
      }),
      env,
      {
        now: () => NOW,
        auditSink: silentAuditSink(),
        rateLimit: { limiter: createInIsolateRateLimiter({ maxRequests: 1_000 }) },
      },
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      result: {
        isError?: boolean;
        content?: readonly { text: string }[];
        structuredContent?: Record<string, unknown>;
        contents?: readonly { uri: string; text: string }[];
      };
      error?: { code: number; message: string };
    };
  };

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const body = await call("tools/call", { name, arguments: args });
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBe(false);
    const raw = body.result.content?.[0]?.text ?? "{}";
    expect(raw).not.toContain("foreign.example.invalid");
    expect(raw).not.toContain(REPORT_TOKEN_A);
    expect(raw).not.toContain(REPORT_TOKEN_B);
    return JSON.parse(raw) as Record<string, unknown>;
  };

  return { call, callTool };
}

function silentAuditSink(): McpAuditSink {
  return { log: () => {}, warn: () => {}, error: () => {} };
}

function createAppliedSqliteDatabase(reads?: number[]): {
  readonly sqlite: DatabaseSync;
  readonly db: TenantDatabase;
} {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  loadMigrations(sqlite);

  const db = {
    prepare(sql: string) {
      const makeStatement = (params: unknown[]) => ({
        bind(...next: unknown[]) {
          return makeStatement(next);
        },
        async first<T = Record<string, unknown>>() {
          const stmt = sqlite.prepare(sql);
          const row = stmt.get(...(params as never[])) as T | undefined;
          reads?.push(row === undefined ? 0 : 1);
          return row ?? null;
        },
        async all<T = Record<string, unknown>>() {
          const stmt = sqlite.prepare(sql);
          const results = stmt.all(...(params as never[])) as T[];
          reads?.push(results.length);
          return { results };
        },
        async run() {
          const stmt = sqlite.prepare(sql);
          const info = stmt.run(...(params as never[]));
          return { meta: { changes: Number(info.changes) } };
        },
      });
      return makeStatement([]);
    },
    async batch(statements: readonly { all(): Promise<{ results: unknown[] }> }[]) {
      const out = [];
      for (const stmt of statements) {
        out.push(await stmt.all());
      }
      return out;
    },
  } as unknown as TenantDatabase;

  return { sqlite, db };
}

function seedDatabase(sqlite: DatabaseSync): void {
  const periodStart = Math.floor(Date.parse("2026-08-18T00:00:00Z") / 1_000);
  const periodEnd = Math.floor(Date.parse("2026-08-19T00:00:00Z") / 1_000);

  sqlite
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?), (?, ?, ?)")
    .run(
      TENANT_A,
      "Tenant A",
      "2026-01-01T00:00:00Z",
      TENANT_B,
      "Tenant B",
      "2026-01-01T00:00:00Z",
    );

  sqlite
    .prepare(
      `INSERT INTO monitored_domain
         (tenant_id, domain, added_at, report_expectation_started_at, ingest_mode, report_token, is_active)
       VALUES (?, ?, ?, ?, 'central', ?, 1),
              (?, ?, ?, ?, 'central', ?, 1),
              (?, ?, ?, ?, 'central', ?, 1)`,
    )
    .run(
      TENANT_A,
      "alpha.example.invalid",
      "2026-01-02T00:00:00Z",
      "2026-01-02T00:00:00Z",
      REPORT_TOKEN_A,
      TENANT_A,
      "beta.example.invalid",
      "2026-01-01T00:00:00Z",
      "2026-01-01T00:00:00Z",
      REPORT_TOKEN_A2,
      TENANT_B,
      "foreign.example.invalid",
      "2026-01-03T00:00:00Z",
      "2026-01-03T00:00:00Z",
      REPORT_TOKEN_B,
    );

  const sha1 = "a".repeat(64);
  const sha2 = "b".repeat(64);
  sqlite
    .prepare(
      `INSERT INTO report
         (id, tenant_id, report_type, reporter_org, reporter_email, external_report_id, policy_domain,
          period_start, period_end, received_at, r2_key, schema_generation, raw_size, sha256,
          authenticity_envelope_from, record_count)
       VALUES (1, ?, 'dmarc-aggregate', 'Receiver Org', 'r@receiver.example.invalid', 'rep-1',
               'alpha.example.invalid', ?, ?, '2026-08-19T01:00:00Z', 'raw/1.xml.gz', 'v1', 100, ?,
               'receiver.example.invalid', 2),
              (2, ?, 'dmarc-aggregate', 'Foreign Org', 'f@foreign.example.invalid', 'rep-2',
               'foreign.example.invalid', ?, ?, '2026-08-19T01:00:00Z', 'raw/2.xml.gz', 'v1', 100, ?,
               'foreign.example.invalid', 1)`,
    )
    .run(TENANT_A, periodStart, periodEnd, sha1, TENANT_B, periodStart, periodEnd, sha2);

  sqlite
    .prepare(
      `INSERT INTO source
         (tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key, classification, first_seen, last_seen)
       VALUES (?, '198.51.100.10', 'mail.alpha.example.invalid', 1, 64500, 'Example Net', NULL, NULL,
               '2026-08-01T00:00:00Z', '2026-08-19T00:00:00Z'),
              (?, '203.0.113.5', NULL, NULL, NULL, NULL, NULL, NULL,
               '2026-08-19T00:00:00Z', '2026-08-19T01:00:00Z'),
              (?, '203.0.113.6', NULL, NULL, NULL, NULL, NULL, NULL,
               '2026-08-19T00:00:00Z', '2026-08-19T01:00:00Z')`,
    )
    .run(TENANT_A, TENANT_A, TENANT_B);

  sqlite
    .prepare(
      `INSERT INTO dmarc_row
         (id, tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from)
       VALUES (1, ?, 1, '198.51.100.10', 20, 'none', 'pass', 'pass', 'alpha.example.invalid'),
              (2, ?, 1, '198.51.100.99', 5, 'none', 'fail', 'fail', 'alpha.example.invalid')`,
    )
    .run(TENANT_A, TENANT_A);

  sqlite
    .prepare(
      `INSERT INTO dmarc_auth_dkim (tenant_id, dmarc_row_id, domain, selector, result, human_result)
       VALUES (?, 1, 'alpha.example.invalid', 's1', 'pass', NULL)`,
    )
    .run(TENANT_A);

  sqlite
    .prepare(
      `INSERT INTO assessment_run (id, tenant_id, domain, started_at, finished_at, score, grade, outcome)
       VALUES (1, ?, 'alpha.example.invalid', '2026-08-19T02:00:00Z', '2026-08-19T02:01:00Z', 75, 'C', 'complete')`,
    )
    .run(TENANT_A);

  sqlite
    .prepare(
      `INSERT INTO assessment_finding
         (tenant_id, assessment_run_id, check_id, status, severity, observed, expected, detail)
       VALUES (?, 1, 'dmarc-policy', 'fail', 'critical', 'v=DMARC1; p=none', 'v=DMARC1; p=reject', 'Policy is monitoring only.')`,
    )
    .run(TENANT_A);

  const validAlertRuleConfig = JSON.stringify({
    configVersion: 1,
    severity: "warn",
    delivery: "immediate",
    scope: "all",
    channelIds: [],
    threshold: 1,
    evaluationIntervalSeconds: 3600,
    dedupeWindowSeconds: 3600,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: {},
  });
  sqlite
    .prepare(
      `INSERT INTO alert_rule (id, tenant_id, rule_type, subject_domain, config_json, is_enabled, created_at, updated_at)
       VALUES (500, ?, 'policy-change', NULL, ?, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    )
    .run(TENANT_A, validAlertRuleConfig);

  sqlite
    .prepare(
      `INSERT INTO alert_event
         (id, tenant_id, alert_rule_id, domain, event_type, severity, detail, created_at, delivery_state)
       VALUES (500, ?, 500, 'alpha.example.invalid', 'policy-change', 'warn', 'Policy drifted to none.', '2026-08-19T03:00:00Z', 'delivered')`,
    )
    .run(TENANT_A);

  sqlite
    .prepare(
      `INSERT INTO spoof_incident
         (tenant_id, incident_id, source_ip, source_network, status, opened_at, last_observed_at, updated_at, updated_by)
       VALUES (?, 'inc-a-1', '203.0.113.5', '203.0.113.0/24', 'open', '2026-08-19T00:00:00Z', '2026-08-19T01:00:00Z', '2026-08-19T01:00:00Z', 'processor'),
              (?, 'inc-b-1', '203.0.113.6', '203.0.113.0/24', 'open', '2026-08-19T00:00:00Z', '2026-08-19T01:00:00Z', '2026-08-19T01:00:00Z', 'processor')`,
    )
    .run(TENANT_A, TENANT_B);

  sqlite
    .prepare(
      `INSERT INTO pending_change
         (tenant_id, id, policy_domain, record_key, record_kind, record_name, record_type,
          current_values_json, proposed_values_json, evidence_json, state, detected_at, expires_at)
       VALUES (?, '01JCHANGE000000000000000001', 'alpha.example.invalid', 'dmarc', 'dmarc',
               '_dmarc.alpha.example.invalid', 'TXT', '["v=DMARC1; p=none"]',
               '["v=DMARC1; p=quarantine"]',
               '{"previousObservedAt":"2026-08-18T00:00:00Z","currentObservedAt":"2026-08-19T00:00:00Z","heuristic":"managed-record-drift"}',
               'pending', '2026-08-19T00:00:00Z', '2026-08-26T00:00:00Z')`,
    )
    .run(TENANT_A);
}
