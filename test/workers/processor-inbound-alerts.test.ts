import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type AlertRuleType, alertRuleDefaultConfig } from "../../src/alerting/rule-catalogue";
import { createAlertEvaluationHandler } from "../../src/coordination/handlers";
import {
  createCorrespondentPostureScheduledHandler,
  createD1CorrespondentPostureRepository,
} from "../../src/features/inbound/posture";
import type { InboundCopyMessage } from "../../src/ingest/inbound/types";
import { createProcessorHandler } from "../../src/workers/processor";
import { loadMigrations } from "../support/migrated-database";

const TENANT = "tenant-a";
const ESTABLISHED = "a".repeat(32);
const NEW = "b".repeat(32);
const DAY = 86_400_000;
const START = Date.parse("2026-03-02T09:00:00.000Z");

let db: DatabaseSync;
let binding: D1Database;
let wakes: string[];
let claims: Map<string, number>;
let receipts: number;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new Error("network disabled in test"))),
  );
  wakes = [];
  claims = new Map();
  receipts = 0;
  db = new DatabaseSync(":memory:");
  loadMigrations(db);
  const at = new Date(START).toISOString();
  db.prepare("INSERT INTO tenant (tenant_id,name,created_at) VALUES (?,'Synthetic',?)").run(
    TENANT,
    at,
  );
  for (const [channel, domain, token] of [
    [ESTABLISHED, "established.example.invalid", "c".repeat(48)],
    [NEW, "new.example.invalid", "d".repeat(48)],
  ] as const) {
    db.prepare(`INSERT INTO monitored_domain (tenant_id,domain,added_at,ingest_mode,report_token,is_active)
      VALUES (?,?,?,'central',?,1)`).run(TENANT, domain, at, token);
    db.prepare(`INSERT INTO inbound_channel_v2 (tenant_id,channel_id,opt_in_state,address_token,
        provider_path,receipt_verification_state,enabled_at,updated_at)
      VALUES (?,?,'enabled',?,'microsoft-365','unverified',?,?)`).run(
      TENANT,
      channel,
      token,
      at,
      at,
    );
    route(channel, domain, at);
    // A published MX makes the channel's mail assessable.
    db.prepare(`INSERT INTO domain_dns_snapshot (tenant_id,id,domain,observed_at,trigger)
      VALUES (?,?,?,?,'scheduled')`).run(TENANT, channel, domain, at);
    db.prepare(`INSERT INTO domain_dns_snapshot_record (tenant_id,snapshot_id,record_kind,lookup_name,
        record_type,selector_key,answer_index,state,value,preference,error_code)
      VALUES (?,?,'mx',?,'MX','',0,'present','10 synthetic.mail.protection.outlook.com.',10,NULL)`).run(
      TENANT,
      channel,
      domain,
    );
  }
  binding = {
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
        run: async () => {
          // D1 returns the rows of a statement with RETURNING from run() too.
          if (statement.columns().length > 0) {
            const results = statement.all(...values);
            return { success: true, results, meta: { changes: results.length } };
          }
          const { changes } = statement.run(...values);
          return { success: true, results: [], meta: { changes: Number(changes) } };
        },
      };
      return prepared;
    },
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  } as unknown as D1Database;
});

afterEach(() => {
  db.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("alerts once when stored messages from new senders spike above the usual level", async () => {
  enableRule();
  await history(ESTABLISHED, { days: 7, newSendersPerDay: 1 });

  await receive(ESTABLISHED, senders("spike", 4));
  await evaluate();
  expect(alerts()).toEqual([]);

  // Repeat mail from senders already seen is not a first contact, however much there is.
  await receive(ESTABLISHED, Array<string>(10).fill("regular"));
  await evaluate();
  expect(alerts()).toEqual([]);

  wakes = [];
  await receive(ESTABLISHED, ["fifth"]);
  expect(wakes).toEqual(["inbound"]);
  await evaluate();
  expect(alerts()).toEqual([{ event_type: "first-contact-surge", severity: "warn", value: 5 }]);

  // Neither more of the same spike nor the end of the 24-hour repeat window alerts again.
  await receive(ESTABLISHED, senders("later", 3));
  await evaluate();
  for (let hour = 0; hour < 48; hour += 6) {
    vi.advanceTimersByTime(6 * 3_600_000);
    await evaluate();
  }
  expect(alerts()).toHaveLength(1);
  expect(signals()).toEqual([{ receiving_channel_id: ESTABLISHED, messages: 8 }]);
});

it("keeps counting a spike until it reaches a higher threshold", async () => {
  enableRule(12);
  await history(ESTABLISHED, { days: 7, newSendersPerDay: 1 });

  await receive(ESTABLISHED, senders("spike", 11));
  await evaluate();
  expect(alerts()).toEqual([]);

  await receive(ESTABLISHED, ["twelfth"]);
  await evaluate();
  expect(alerts()).toEqual([{ event_type: "first-contact-surge", severity: "warn", value: 12 }]);
});

it("stays quiet for a new domain, even beside one with history", async () => {
  enableRule();
  // One set-up message long before the domain goes live is not a baseline.
  await receive(NEW, ["set-up-test"]);
  await history(ESTABLISHED, { days: 7, newSendersPerDay: 1 });

  await receive(NEW, senders("go-live", 20));
  vi.advanceTimersByTime(DAY);
  await receive(NEW, senders("second-day", 20));
  await evaluate();

  expect(signals()).toEqual([]);
  expect(alerts()).toEqual([]);
});

it("starts again when a receiving channel is pointed at another domain", async () => {
  enableRule();
  await history(ESTABLISHED, { days: 7, newSendersPerDay: 1 });
  db.exec("DELETE FROM inbound_receiving_route_v2");
  route(ESTABLISHED, "new.example.invalid", new Date().toISOString());

  await receive(ESTABLISHED, senders("other-domain", 20));
  await evaluate();

  expect(alerts()).toEqual([]);
});

it("stays quiet when many new senders a day is normal", async () => {
  enableRule();
  await history(ESTABLISHED, { days: 7, newSendersPerDay: 10 });

  await receive(ESTABLISHED, senders("ordinary", 12));
  await evaluate();

  expect(alerts()).toEqual([]);
});

const ONE_PER_MESSAGE = [
  {
    ruleType: "inbound-spoof-observed",
    sender: "established.example.invalid",
    authentication: "dmarc=fail header.from=established.example.invalid",
  },
  { ruleType: "lookalike-correspondent-observed", sender: "establ1shed.example.invalid" },
  { ruleType: "reply-to-mismatch", sender: "source.invalid", replyTo: "elsewhere.invalid" },
] as const;

it.each(ONE_PER_MESSAGE)("$ruleType alerts once for each message over 48 hours", async (mail) => {
  enableRule(1, mail.ruleType);
  await receive(ESTABLISHED, ["first"], mail);
  for (let hour = 0; hour < 48; hour += 1) {
    if (hour === 30) await receive(ESTABLISHED, ["first"], mail);
    await evaluate();
    expect(alerts()).toHaveLength(hour < 30 ? 1 : 2);
    vi.advanceTimersByTime(3_600_000);
  }
});

it.each(ONE_PER_MESSAGE)("$ruleType still alerts for late and burst messages", async (mail) => {
  enableRule(1, mail.ruleType);
  await receive(ESTABLISHED, Array<string>(50).fill("busy"), mail);
  await evaluate();
  expect(alerts()).toHaveLength(50);

  // Received before all of those, but stored after them.
  await receive(ESTABLISHED, ["late"], {
    ...mail,
    receivedAt: new Date(Date.now() - 2 * DAY).toISOString(),
  });
  await evaluate();
  expect(alerts()).toHaveLength(51);

  // More than one read holds: the rest follow on the next run.
  await receive(ESTABLISHED, Array<string>(60).fill("burst"), mail);
  await evaluate();
  await evaluate();
  expect(alerts()).toHaveLength(111);
});

const POSTURE_RULE = "correspondent-posture-regression";

it.each([
  { delivery: "immediate", assessedDaily: false },
  { delivery: "immediate", assessedDaily: true },
  { delivery: "digest", assessedDaily: false },
  { delivery: "digest", assessedDaily: true },
] as const)(
  "alerts once over 48 hours for an unchanged posture regression ($delivery, assessed daily: $assessedDaily)",
  async ({ delivery, assessedDaily }) => {
    enableRule(10, POSTURE_RULE, delivery);
    await receive(ESTABLISHED, ["first"]);
    await assess("reject");
    await assess("quarantine");
    for (let hour = 0; hour < 48; hour += 1) {
      if (assessedDaily && hour > 0 && hour % 24 === 0) await assess("quarantine");
      await evaluate();
      expect(alerts()).toHaveLength(1);
      vi.advanceTimersByTime(3_600_000);
    }
  },
);

it("alerts again when the posture regresses further, or recovers and regresses again", async () => {
  enableRule(10, POSTURE_RULE);
  await receive(ESTABLISHED, ["first"]);
  const steps = [
    { policy: "reject", total: 0 },
    { policy: "quarantine", total: 1 },
    { policy: "none", total: 2 },
    { policy: "reject", total: 2 },
    { policy: "quarantine", total: 3 },
  ] as const;
  for (const { policy, total } of steps) {
    await assess(policy);
    await evaluate();
    expect(alerts()).toHaveLength(total);
    vi.advanceTimersByTime(3_600_000);
  }
});

/** Assess the correspondent's posture as the daily job does, with a published DMARC policy. */
async function assess(policy: "none" | "quarantine" | "reject"): Promise<void> {
  const finding = (checkId: string, observed: string) => ({
    checkId,
    status: "pass" as const,
    observed,
    expected: null,
    detail: null,
  });
  const result = await createCorrespondentPostureScheduledHandler({
    repository: createD1CorrespondentPostureRepository(binding),
    checks: {
      run: async () => [
        finding("dmarc-policy", `1 DMARC record; policy ${policy}; subdomain reject`),
        finding("tls-mta-sts", "mode=enforce; max_age=604800"),
      ],
    },
    assessmentBudget: 25,
  })(TENANT);
  expect(result.assessed).toBe(1);
  vi.advanceTimersByTime(1_000);
}

function route(channel: string, domain: string, at: string): void {
  db.prepare(`INSERT INTO inbound_receiving_route_v2 (tenant_id,channel_id,receiving_domain,
      expected_mailbox_domains_json,approved_gateway_domains_json,updated_at)
    VALUES (?,?,?,'["mx.mailbox.invalid"]','[]',?)`).run(TENANT, channel, domain, at);
}

function senders(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}-${String(index)}`);
}

/** Mail on each day up to today, always including one sender that is already known. */
async function history(
  channel: string,
  { days, newSendersPerDay }: { days: number; newSendersPerDay: number },
): Promise<void> {
  for (let day = 0; day < days; day += 1) {
    await receive(channel, ["regular", ...senders(`day-${String(day)}`, newSendersPerDay)]);
    vi.advanceTimersByTime(DAY);
  }
}

/** Store one message from each sender through the Queue, as the ingest Worker sends it. */
async function receive(
  channel: string,
  from: readonly string[],
  {
    sender: senderDomain = "source.invalid",
    authentication = "dmarc=pass",
    replyTo,
    receivedAt = new Date().toISOString(),
  }: { sender?: string; authentication?: string; replyTo?: string; receivedAt?: string } = {},
): Promise<void> {
  const messages = [];
  for (const sender of from) {
    receipts += 1;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sender));
    const hmac = Buffer.from(digest).toString("hex");
    const body: InboundCopyMessage = {
      kind: "inbound-copy",
      receiptId: `receipt-${String(receipts)}`,
      tenantId: TENANT,
      receivingChannelId: channel,
      correspondent: {
        senderDomain,
        envelopeSenderHmac: hmac,
        headerFromHmac: hmac,
      },
      receivedAt,
      classification: "dual-delivery",
      headers: {
        senderDomain,
        ...(replyTo === undefined ? {} : { replyToDomain: replyTo }),
        recipientDomains: ["example.invalid"],
        authenticationResults: [`synthetic.mail.protection.outlook.com; ${authentication}`],
        receivedSpf: [],
        arcAuthenticationResults: [],
        arcSeals: [],
        listIdDomains: [],
      },
      authenticationEvidencePolicy: "rfc8617-arc",
      verdictProvenance: "unverified-channel",
    };
    messages.push({
      id: body.receiptId,
      timestamp: new Date(),
      body,
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    });
  }
  await createProcessorHandler().queue(
    { queue: "ingest", messages, ackAll: vi.fn(), retryAll: vi.fn() } as never,
    environment() as never,
  );
  for (const message of messages) {
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  }
}

/** Run the tenant's alert rules the way its coordinator does. */
async function evaluate(): Promise<void> {
  const now = Date.now();
  const result = await createAlertEvaluationHandler(environment() as never, {
    listPolicyDomains: async () => ["established.example.invalid"],
  }).runChunk({
    tenantId: TENANT,
    deadlineAt: now + 60_000,
    // A wake makes the rule due before its hourly interval.
    triggeredAt: Object.fromEntries(
      ["first-contact-surge", POSTURE_RULE, ...ONE_PER_MESSAGE.map(({ ruleType }) => ruleType)].map(
        (rule) => [rule, now + 1],
      ),
    ),
  } as never);
  expect(result).toMatchObject({ outcome: "complete", errorCode: null });
  vi.advanceTimersByTime(1_000);
}

function environment() {
  const coordinator = {
    async scheduleNextRun(_kind: string, _at: number, source?: string) {
      if (source !== undefined) wakes.push(source);
    },
    // The coordinator lets a confirmed key alert again once its window has passed.
    async claimEvent(key: string, withinMs: number) {
      const claimedAt = claims.get(key);
      if (claimedAt !== undefined && claimedAt + withinMs > Date.now()) {
        return { claimed: false, claimToken: null, suppressedUntil: claimedAt + withinMs };
      }
      claims.set(key, Date.now());
      return { claimed: true, claimToken: key, suppressedUntil: null };
    },
    confirmEvent: async () => true,
    releaseClaim: async () => true,
    deferEvent: async () => undefined,
  };
  return {
    DB: binding,
    CACHE: { get: async () => null, put: async () => undefined },
    REFERENCE_DATA: { get: async () => null },
    ARCHIVE: {},
    ANALYTICS: { writeDataPoint: vi.fn() },
    ALERT_CHANNEL_APPROVED_HOSTS: "[]",
    EMAIL: { send: async () => ({ messageId: "synthetic" }) },
    NOTIFICATION_FROM_ADDRESS: "alerts@reports.example.invalid",
    TENANT_COORDINATOR: { getByName: () => coordinator },
    REPORTING_DOMAIN: "reports.example.invalid",
    DNS_RESOLVER_PRIMARY: "https://resolver.example.invalid/dns-query",
    DNS_RESOLVER_SECONDARY: "https://resolver2.example.invalid/dns-query",
    APPLICATION_BASE_URL: "https://app.example.invalid",
    MAX_RAW_REPORT_BYTES: "1048576",
    MAX_DECOMPRESSED_BYTES: "4194304",
  };
}

function enableRule(
  threshold = 5,
  ruleType: AlertRuleType = "first-contact-surge",
  delivery: "immediate" | "digest" = alertRuleDefaultConfig(ruleType, "").delivery,
): void {
  // A spoof rule belongs to one monitored domain.
  const subject = ruleType === "inbound-spoof-observed" ? "established.example.invalid" : null;
  const config = {
    ...alertRuleDefaultConfig(ruleType, subject ?? ""),
    threshold,
    delivery,
    channelIds: ["operations"],
  };
  db.prepare(`INSERT INTO alert_channel (tenant_id,channel_id,kind,enabled,target,created_at)
    VALUES (?,'operations','email',1,'operations@example.invalid',?)`).run(
    TENANT,
    new Date().toISOString(),
  );
  db.prepare(`INSERT INTO alert_rule (tenant_id,rule_type,subject_domain,config_json,is_enabled,
      created_at,updated_at) VALUES (?,?,?,?,1,?,?)`).run(
    TENANT,
    ruleType,
    subject,
    JSON.stringify(config),
    new Date().toISOString(),
    new Date().toISOString(),
  );
}

function alerts() {
  return db
    .prepare(`SELECT event_type, severity, json_extract(detail,'$.value') AS value
      FROM alert_event WHERE tenant_id = ? ORDER BY created_at`)
    .all(TENANT);
}

function signals() {
  return db
    .prepare(`SELECT receiving_channel_id,
        json_extract(evidence_json,'$.firstContactMessages') AS messages
      FROM inbound_signal WHERE tenant_id = ? AND kind = 'first-contact-surge'`)
    .all(TENANT);
}
