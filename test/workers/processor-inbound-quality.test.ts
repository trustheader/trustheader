import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { alertRuleDefaultConfig } from "../../src/alerting/rule-catalogue";
import { buildPublicSuffixIndex } from "../../src/assessment/checks/dmarc/public-suffix";
import { createD1DomainSnapshotStore } from "../../src/data/domain-snapshots";
import { createD1InboundChannelStore } from "../../src/features/inbound/channel";
import { assessInboundEvidence } from "../../src/features/inbound/verdict-quality";
import { rememberInboundOriginal } from "../../src/ingest/inbound/original-message";
import type { InboundCopyMessage } from "../../src/ingest/inbound/types";
import type { VersionedR2Bucket } from "../../src/reference-data/versioned-r2";
import type { DohJsonMessage } from "../../src/shared/resolver";
import {
  createProcessorHandler,
  resolveTrustedInboundMxObservation,
} from "../../src/workers/processor";
import { loadMigrations } from "../support/migrated-database";

const A = "a".repeat(32);
const B = "b".repeat(32);
const T = new Date().toISOString();

function fixture() {
  const db = new DatabaseSync(":memory:");
  loadMigrations(db);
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

function registrationFixture() {
  const existing = fixture();
  existing.db.exec(`INSERT INTO tenant (tenant_id,name,created_at) VALUES ('tenant-b','Synthetic peer','${T}');
    INSERT INTO monitored_domain (tenant_id,domain,added_at,ingest_mode,report_token,is_active)
      VALUES ('tenant-a','child.source.invalid','${T}','central','${"f".repeat(48)}',1),
             ('tenant-b','child.source.invalid','${T}','central','${"c".repeat(48)}',0);`);

  // Build bytes only: loading or promoting here would hide a missing loader at the entrypoint.
  const encoded = buildPublicSuffixIndex("invalid\n");
  const bytes = vi.fn(async () => encoded);
  const get = vi.fn<VersionedR2Bucket["get"]>(async (key) =>
    key === "public-suffix-list/current.v1.bin" ? { etag: "synthetic-psl", bytes } : null,
  );
  const bucket: Pick<VersionedR2Bucket, "get"> = { get };
  const registeredAt = new Date(Date.parse(T) - 86_400_000).toISOString();
  const requests: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    requests.push(url.toString());
    if (url.toString() === "https://data.iana.org/rdap/dns.json") {
      return Response.json({
        services: [[["invalid"], ["https://registry.example.invalid/rdap/"]]],
      });
    }
    if (url.toString() === "https://registry.example.invalid/rdap/domain/source.invalid") {
      return Response.json({
        objectClassName: "domain",
        ldhName: "source.invalid",
        events: [
          { eventAction: "registration", eventDate: registeredAt },
          { eventAction: "expiration", eventDate: "2030-01-01T00:00:00.000Z" },
        ],
        status: ["client transfer prohibited"],
        nameservers: [{ ldhName: "ns.source.invalid" }],
        entities: [{ roles: ["registrant"], handle: "synthetic-registrant" }],
        secureDNS: { delegationSigned: true },
      });
    }
    // A registry does not publish a registration object for the monitored child.
    if (url.toString() === "https://registry.example.invalid/rdap/domain/child.source.invalid") {
      return Response.json({ errorCode: 400 }, { status: 400 });
    }
    if (
      (url.hostname === "resolver.example.invalid" ||
        url.hostname === "resolver2.example.invalid") &&
      url.pathname === "/dns-query"
    ) {
      const answer = { Status: 0, Answer: [] } satisfies DohJsonMessage;
      return Response.json(answer);
    }
    throw new Error(`Unexpected network request: ${url.toString()}`);
  });
  vi.stubGlobal("fetch", fetcher);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const cache: Partial<KVNamespace> = {
    get: (async (key: string | string[]) =>
      Array.isArray(key) ? new Map(key.map((item) => [item, null])) : null) as KVNamespace["get"],
    put: async () => undefined,
  };
  // Only cloud-binding edges are partial; the processor, RDAP client and decoder remain real.
  const env: Partial<Cloudflare.ProcessorEnv> = {
    DB: existing.binding,
    CACHE: cache as KVNamespace,
    REFERENCE_DATA: bucket as R2Bucket,
    ARCHIVE: {} as R2Bucket,
    ANALYTICS: { writeDataPoint: vi.fn() },
    REPORTING_DOMAIN: "reports.example.invalid",
    DNS_RESOLVER_PRIMARY: "https://resolver.example.invalid/dns-query",
    DNS_RESOLVER_SECONDARY: "https://resolver2.example.invalid/dns-query",
    MAX_RAW_REPORT_BYTES: "1048576",
    MAX_DECOMPRESSED_BYTES: "4194304",
  };
  return { ...existing, env: env as Cloudflare.ProcessorEnv, get, bytes, requests, registeredAt };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("processor cold PSL registration wiring", () => {
  it("scheduled portfolio cold-loads R2 PSL and persists the parent registration under the monitored child", async () => {
    vi.resetModules();
    const { runScheduledPortfolioMonitoring } = await import("../../src/workers/processor");
    const { db, env, get, bytes, requests } = registrationFixture();
    try {
      db.exec("UPDATE monitored_domain SET is_active = 0 WHERE domain <> 'child.source.invalid'");
      const result = await runScheduledPortfolioMonitoring(env);
      expect(requests.filter((url) => url.startsWith("https://registry.example.invalid/"))).toEqual(
        ["https://registry.example.invalid/rdap/domain/source.invalid"],
      );
      expect(get.mock.calls).toEqual([["public-suffix-list/current.v1.bin"]]);
      expect(bytes).toHaveBeenCalledOnce();
      expect(result).toEqual({
        tenants: 3, // The migrations also create the default tenant.
        domains: 1,
        registrationNoRdapService: 0,
        registrationUnavailable: 0,
        dependencyUnavailable: 0,
        truncatedTenants: 0,
        stoppedEarly: false,
      });
      expect(
        db
          .prepare(`SELECT tenant_id,domain,expires_at,lock_codes_json,nameservers_json,
          registrant_handle,delegation_signed,rdap_url,changed_fields_json FROM registration_state`)
          .all(),
      ).toEqual([
        {
          tenant_id: "tenant-a",
          domain: "child.source.invalid",
          expires_at: "2030-01-01T00:00:00.000Z",
          lock_codes_json: '["client transfer prohibited"]',
          nameservers_json: '["ns.source.invalid"]',
          registrant_handle: "synthetic-registrant",
          delegation_signed: 1,
          rdap_url: "https://registry.example.invalid/rdap/domain/source.invalid",
          changed_fields_json: '["initial-observation"]',
        },
      ]);
      expect(db.prepare("SELECT * FROM registration_refresh_outcome").all()).toEqual([]);
      expect(
        db
          .prepare(
            "SELECT tenant_id,domain,is_active FROM monitored_domain WHERE domain = ? ORDER BY tenant_id",
          )
          .all("child.source.invalid"),
      ).toEqual([
        { tenant_id: "tenant-a", domain: "child.source.invalid", is_active: 1 },
        { tenant_id: "tenant-b", domain: "child.source.invalid", is_active: 0 },
      ]);
    } finally {
      db.close();
    }
  });

  it.each([
    { late: "lookup", signal: "change", outcome: "skipped", wakes: 0 },
    { late: "save", signal: "change", outcome: undefined, wakes: 1 },
    { late: "save", signal: "expiry warning", outcome: undefined, wakes: 1 },
  ])("keeps a registration $signal when its $late outlasts the stop time", async (scenario) => {
    vi.resetModules();
    const { runScheduledPortfolioMonitoring } = await import("../../src/workers/processor");
    const { db, binding, env } = registrationFixture();
    const respond = globalThis.fetch;
    const late = () => new Promise((resolve) => setTimeout(resolve, 70_000));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (scenario.late === "lookup" && url.hostname === "registry.example.invalid") await late();
      return respond(input, init);
    });
    const batch = binding.batch.bind(binding);
    let batches = 0;
    env.DB = Object.assign(binding, {
      batch: async (statements: D1PreparedStatement[]) => {
        batches += 1;
        if (scenario.late === "save") await late();
        return batch(statements);
      },
    });
    const wake = vi.fn(async () => undefined);
    env.TENANT_COORDINATOR = {
      getByName: () => ({ scheduleNextRun: wake }),
    } as unknown as Cloudflare.ProcessorEnv["TENANT_COORDINATOR"];
    const before = scenario.signal === "change" ? "earlier-registrant" : "synthetic-registrant";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      if (scenario.signal === "expiry warning") {
        const config = {
          ...alertRuleDefaultConfig("registration-change", "child.source.invalid"),
          parameters: { expiryWarningDays: 36_500 },
        };
        db.prepare(`INSERT INTO alert_rule (tenant_id,rule_type,subject_domain,config_json,is_enabled,created_at,updated_at)
          VALUES ('tenant-a','registration-change','child.source.invalid',?,1,?,?)`).run(
          JSON.stringify(config),
          T,
          T,
        );
      }
      db.exec(`UPDATE monitored_domain SET is_active = 0 WHERE domain <> 'child.source.invalid';
        INSERT INTO registration_state (tenant_id,domain,observed_at,expires_at,lock_codes_json,nameservers_json,registrant_handle,delegation_signed,rdap_url,changed_fields_json)
          VALUES ('tenant-a','child.source.invalid','${T}','2030-01-01T00:00:00.000Z','["client transfer prohibited"]','["ns.source.invalid"]','${before}',1,'https://registry.example.invalid/rdap/domain/source.invalid','[]');`);
      const outcome = () =>
        db.prepare("SELECT outcome FROM registration_refresh_outcome").get()?.["outcome"];
      const run = runScheduledPortfolioMonitoring(env);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await run).toMatchObject({ domains: 1, stoppedEarly: true });
      expect(outcome()).toBe("skipped");
      expect(wake).not.toHaveBeenCalled();

      await vi.runAllTimersAsync();
      expect(batches).toBeGreaterThan(0);
      expect(outcome()).toBe(scenario.outcome);
      expect(
        db.prepare("SELECT registrant_handle FROM registration_state").get()?.["registrant_handle"],
      ).toBe(scenario.late === "lookup" ? before : "synthetic-registrant");
      expect(wake).toHaveBeenCalledTimes(scenario.wakes);
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it("wakes alerts for a dependency change saved after the stop time once close-out ends", async () => {
    vi.resetModules();
    const { runScheduledPortfolioMonitoring } = await import("../../src/workers/processor");
    const { db, binding, env } = registrationFixture();
    const respond = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname !== "/dns-query") return respond(input, init);
      const name = url.searchParams.get("name") ?? "";
      // The include target publishes no SPF record, which is a conclusive failure.
      const Answer =
        name.replace(/\.$/u, "") === "child.source.invalid" &&
        url.searchParams.get("type") === "TXT"
          ? [{ name, type: 16, TTL: 60, data: "v=spf1 include:spf.source.invalid -all" }]
          : [];
      return Response.json({ Status: 0, Answer } satisfies DohJsonMessage);
    });
    const batch = binding.batch.bind(binding);
    env.DB = Object.assign(binding, {
      batch: async (statements: D1PreparedStatement[]) => {
        await new Promise((resolve) => setTimeout(resolve, 70_000));
        return batch(statements);
      },
    });
    // The stop leaves the rotation write pending, so close-out ends after the late save.
    env.CACHE = Object.assign(env.CACHE, {
      put: async (key: string) => {
        if (key.startsWith("portfolio-monitor:rotation:"))
          await new Promise((resolve) => setTimeout(resolve, 30_000));
      },
    });
    const wake = vi.fn(async () => undefined);
    env.TENANT_COORDINATOR = {
      getByName: () => ({ scheduleNextRun: wake }),
    } as unknown as Cloudflare.ProcessorEnv["TENANT_COORDINATOR"];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      db.exec(`UPDATE monitored_domain SET is_active = 0 WHERE domain <> 'child.source.invalid';
        INSERT INTO dependency_state (tenant_id,policy_domain,dependency_kind,dependency,status,previous_status,detail,checked_at,state_changed_at)
          VALUES ('tenant-a','child.source.invalid','spf-include','spf.source.invalid','healthy',NULL,'synthetic','${T}','${T}');`);
      const status = () =>
        db
          .prepare("SELECT status FROM dependency_state WHERE dependency = 'spf.source.invalid'")
          .get()?.["status"];
      const run = runScheduledPortfolioMonitoring(env);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(status()).toBe("healthy");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(status()).toBe("hard-failure");
      expect(wake).not.toHaveBeenCalled();

      await vi.runAllTimersAsync();
      expect(await run).toMatchObject({ stoppedEarly: true });
      expect(wake).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it("inbound queue cold-loads R2 PSL and acknowledges a persisted parent registration signal for the original child", async () => {
    vi.resetModules();
    const { createProcessorHandler } = await import("../../src/workers/processor");
    const { db, env, get, bytes, requests, registeredAt } = registrationFixture();
    const original = copy(A, "receipt-parent-registration", [
      "synthetic.mail.protection.outlook.com; dmarc=pass",
    ]);
    const body: InboundCopyMessage = {
      ...original,
      correspondent: { senderDomain: "child.source.invalid" },
      headers: { ...original.headers, senderDomain: "child.source.invalid" },
    };
    const ack = vi.fn();
    const retry = vi.fn();
    try {
      await createProcessorHandler().queue(
        {
          queue: "ingest",
          messages: [{ id: "psl-inbound", timestamp: new Date(T), body, attempts: 1, ack, retry }],
          ackAll: vi.fn(),
          retryAll: vi.fn(),
        } as never,
        env,
      );
      expect(requests.filter((url) => url.startsWith("https://registry.example.invalid/"))).toEqual(
        ["https://registry.example.invalid/rdap/domain/source.invalid"],
      );
      expect(get.mock.calls).toEqual([["public-suffix-list/current.v1.bin"]]);
      expect(bytes).toHaveBeenCalledOnce();
      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      expect(
        db.prepare("SELECT tenant_id,sender_domain,observed_count FROM correspondent").all(),
      ).toEqual([
        { tenant_id: "tenant-a", sender_domain: "child.source.invalid", observed_count: 1 },
      ]);
      expect(
        db
          .prepare(`SELECT tenant_id,evidence_id,correspondent_sender_domain,receiving_channel_id,
          quality_status FROM inbound_evidence`)
          .all(),
      ).toEqual([
        {
          tenant_id: "tenant-a",
          evidence_id: "receipt-parent-registration",
          correspondent_sender_domain: "child.source.invalid",
          receiving_channel_id: A,
          quality_status: "assessable",
        },
      ]);
      expect(
        db
          .prepare(`SELECT tenant_id,subject_correspondent_domain,receiving_channel_id,quality_status,
          json_extract(evidence_json,'$.registrationDate') AS registration_date,
          json_extract(evidence_json,'$.registrationAgeDays') AS registration_age_days,
          json_extract(evidence_json,'$.source') AS source
          FROM inbound_signal WHERE kind = 'newly-registered'`)
          .all(),
      ).toEqual([
        {
          tenant_id: "tenant-a",
          subject_correspondent_domain: "child.source.invalid",
          receiving_channel_id: A,
          quality_status: "assessable",
          registration_date: registeredAt,
          registration_age_days: 1,
          source: "rdap",
        },
      ]);
    } finally {
      db.close();
    }
  });
});

it("suppresses equivalent signals on both queues and resumes a canonical delivery after failure", async () => {
  const { db, env } = registrationFixture();
  const base = copy(A, "first-original", ["synthetic.mail.protection.outlook.com; dmarc=pass"]);
  const original: InboundCopyMessage = {
    ...base,
    correspondent: {
      senderDomain: "child.source.invalid",
      envelopeSenderHmac: "a".repeat(64),
      headerFromHmac: "b".repeat(64),
    },
    headers: { ...base.headers, senderDomain: "child.source.invalid" },
  };
  const equivalent = { ...original, receiptId: "equivalent-original" };
  const distinct = { ...original, receiptId: "distinct-original" };
  const secret = async () => "synthetic-test-key";
  const handler = createProcessorHandler();
  async function deliver(body: InboundCopyMessage, queue = "ingest", shouldRetry = false) {
    const ack = vi.fn();
    const retry = vi.fn();
    await handler.queue(
      {
        queue,
        messages: [{ id: body.receiptId, timestamp: new Date(T), body, attempts: 1, ack, retry }],
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      } as never,
      env,
    );
    if (shouldRetry) {
      expect(ack).not.toHaveBeenCalled();
      expect(retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 30 });
    } else {
      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
    }
  }
  try {
    await rememberInboundOriginal(env.DB, original, "<same@source.invalid>", secret);
    await rememberInboundOriginal(env.DB, equivalent, "<same@source.invalid>", secret);
    await rememberInboundOriginal(env.DB, distinct, "<different@source.invalid>", secret);
    db.exec(`CREATE TRIGGER reject_synthetic_signal BEFORE INSERT ON inbound_signal
      BEGIN SELECT RAISE(ABORT, 'synthetic signal write failure'); END;`);
    await deliver(original, "ingest", true);
    expect(db.prepare("SELECT evidence_id FROM inbound_evidence").all()).toEqual([
      { evidence_id: "first-original" },
    ]);
    expect(db.prepare("SELECT signal_id FROM inbound_signal").all()).toEqual([]);
    db.exec("DROP TRIGGER reject_synthetic_signal");
    await deliver(equivalent);
    await deliver(equivalent, "ingest-dlq");
    expect(db.prepare("SELECT signal_id FROM inbound_signal").all()).toEqual([]);
    await deliver(original, "ingest-dlq");
    await deliver(distinct);
    expect(
      db
        .prepare(`SELECT evidence_id, quality_status FROM inbound_evidence
      WHERE tenant_id = 'tenant-a' ORDER BY evidence_id`)
        .all(),
    ).toEqual([
      { evidence_id: "distinct-original", quality_status: "assessable" },
      { evidence_id: "first-original", quality_status: "assessable" },
    ]);
    expect(
      db
        .prepare(`SELECT signal_id FROM inbound_signal
      WHERE tenant_id = 'tenant-a' AND kind = 'newly-registered' ORDER BY signal_id`)
        .all(),
    ).toEqual([
      { signal_id: "distinct-original:newly-registered:child.source.invalid" },
      { signal_id: "first-original:newly-registered:child.source.invalid" },
    ]);
  } finally {
    db.close();
  }
});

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
