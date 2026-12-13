import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";

import { createD1DomainSnapshotStore } from "../../src/data/domain-snapshots";
import { createD1InboundChannelStore } from "../../src/features/inbound/channel";
import { handleInboundCopyAtEdge } from "../../src/ingest/inbound/edge";
import type { InboundQueueMessage } from "../../src/ingest/inbound/types";
import { createProcessorHandler } from "../../src/workers/processor";

const tenantId = "inbound-self-spoof-test";
const domain = "monitored.invalid";
const mailboxMx = "mx.mailbox.invalid";
const reportingDomain = "reports.invalid";
const receivedAt = new Date().toISOString();
const token = "ab".repeat(24);
const channelId = "cd".repeat(16);

function database(): D1Database {
  if (env.DB === undefined) throw new Error("test D1 binding is missing");
  return env.DB;
}

beforeAll(async () => {
  const db = database();
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  await db.batch([
    db
      .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
      .bind(tenantId, "Synthetic inbound test", receivedAt),
    db
      .prepare(
        `INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
       VALUES (?, ?, ?, 'central', ?, 1)`,
      )
      .bind(tenantId, domain, receivedAt, "ef".repeat(24)),
  ]);
  const channels = createD1InboundChannelStore(db, {
    now: () => new Date(receivedAt),
    randomToken: () => token,
    randomChannelId: () => channelId,
  });
  await channels.enable(tenantId, "google-workspace");
  await channels.saveReceivingRoute(tenantId, channelId, {
    receivingDomain: domain,
    expectedMailboxDomains: [mailboxMx],
    approvedGatewayDomains: [],
  });
  await createD1DomainSnapshotStore(db).persist({
    id: "inbound-self-spoof-mx",
    tenantId,
    domain,
    observedAt: receivedAt,
    trigger: "scheduled",
    records: [
      {
        recordKind: "mx",
        lookupName: domain,
        recordType: "MX",
        selectorKey: "",
        answerIndex: 0,
        state: "present",
        value: `10 ${mailboxMx}.`,
        preference: 10,
        errorCode: null,
      },
    ],
  });
});

it("joins a crafted inbound self-spoof signal to its assessable receipt and correspondent", async () => {
  const receiptId = "monitored-from-dmarc-fail";
  const row = await ingestAndRead(receiptId, "self-spoof", [
    `Authentication-Results: ${mailboxMx}; dmarc=fail header.from=${domain}; spf=pass; dkim=pass; compauth=pass`,
  ]);

  expect(row).toMatchObject({
    evidence_id: receiptId,
    sender_domain: domain,
    verdict_provenance: "unverified-channel",
    receipt_quality: "assessable",
    signal_kind: "self-spoof",
    signal_quality: "assessable",
  });
  expect(JSON.parse(row?.signal_evidence ?? "null")).toMatchObject({
    fromDomain: domain,
    monitoredDomain: domain,
    failingMethods: ["dmarc"],
    verdictProvenance: "unverified-channel",
    receiverObservations: [
      expect.objectContaining({ method: "compauth", treatment: "observation-only" }),
    ],
  });
});

it("persists only the reply domain for an assessable mismatch", async () => {
  const row = await ingestAndRead("different-reply", "reply-to-mismatch", [
    "Reply-To: <private-reply@reply.invalid>",
    `Authentication-Results: ${mailboxMx}; dmarc=pass header.from=${domain}`,
  ]);
  expect(JSON.parse(row?.signal_evidence ?? "null")).toMatchObject({
    fromDomain: domain,
    replyToDomain: "reply.invalid",
  });
});
it.each([
  ["component-failure-after-dmarc-pass", `dmarc=pass header.from=${domain}; spf=fail; dkim=fail`],
  ["different-from-domain", "dmarc=fail header.from=elsewhere.invalid"],
  ["missing-dmarc-identity", "dmarc=fail"],
  [
    "conflicting-dmarc-reports",
    `dmarc=fail header.from=${domain}; dmarc=pass header.from=${domain}`,
  ],
  ["component-failure-without-dmarc", "spf=fail; dkim=pass"],
])("does not persist self-spoof for %s", async (receiptId, results) => {
  const row = await ingestAndRead(receiptId, "self-spoof", [
    `Authentication-Results: ${mailboxMx}; ${results}`,
  ]);

  expect(row).toMatchObject({
    evidence_id: receiptId,
    sender_domain: domain,
    receipt_quality: "assessable",
    signal_kind: null,
  });
});

it("keeps a forwarding hop not assessable even when it carries a DMARC failure", async () => {
  const row = await ingestAndRead("forwarded-failure", "not-assessable", [
    `Authentication-Results: ${mailboxMx}; dmarc=fail header.from=${domain}`,
    `ARC-Authentication-Results: i=1; ${mailboxMx}; dmarc=fail header.from=${domain}`,
  ]);
  expect(row).toMatchObject({
    receipt_quality: "not-assessable",
    signal_kind: "not-assessable",
    signal_quality: "not-assessable",
  });
  expect(JSON.parse(row?.signal_evidence ?? "null")).toMatchObject({
    reason: "forwarded-re-evaluation",
    excludedFromScores: true,
    excludedFromRates: true,
  });
});

it("rejects an oversized authentication header via SMTP before queuing any metadata", async () => {
  const send = vi.fn();
  const rejected: string[] = [];
  await ingest(
    "oversized-authentication",
    [
      `Authentication-Results: ${mailboxMx}; dmarc=fail header.from=${domain} (${"x".repeat(8_192)})`,
    ],
    send,
    (reason) => rejected.push(reason),
  );
  expect(rejected).toEqual(["inbound extraction rejected: inbound-header-value-too-large"]);
  expect(send).not.toHaveBeenCalled();
});

async function ingestAndRead(
  receiptId: string,
  kind: "self-spoof" | "not-assessable" | "reply-to-mismatch",
  headers: readonly string[],
) {
  const queued: InboundQueueMessage[] = [];
  await ingest(receiptId, headers, async (body) => {
    queued.push(structuredClone(body));
  });
  const [body] = queued;
  if (queued.length !== 1 || body?.kind !== "inbound-copy") {
    throw new Error("expected one inbound-copy from ingest");
  }
  expect(JSON.stringify(body)).not.toMatch(
    /private-reply|envelope-sender|synthetic-sender|synthetic-recipient|synthetic-body-marker/u,
  );

  const scheduleNextRun = vi.fn(async () => undefined);
  const getByName = vi.fn(() => ({ scheduleNextRun }));
  const delivery = {
    id: receiptId,
    timestamp: new Date(receivedAt),
    body,
    attempts: 1,
    ack: vi.fn(),
    retry: vi.fn(),
  } satisfies Message;
  const network = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("network disabled in test"));
  try {
    await createProcessorHandler().queue(
      {
        queue: "test-ingest",
        messages: [delivery],
        metadata: { metrics: { backlogCount: 1, backlogBytes: 0 } },
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      },
      { ...env, TENANT_COORDINATOR: { getByName } } as unknown as Cloudflare.ProcessorEnv,
    );
  } finally {
    network.mockRestore();
  }
  if (receiptId === "monitored-from-dmarc-fail" || kind === "reply-to-mismatch") {
    expect(getByName).toHaveBeenCalledWith(tenantId);
    expect(scheduleNextRun).toHaveBeenCalledWith("alert-evaluation", expect.any(Number), "inbound");
  }
  expect(delivery.ack).toHaveBeenCalledOnce();
  expect(delivery.retry).not.toHaveBeenCalled();

  return database()
    .prepare(
      `SELECT e.evidence_id, c.sender_domain, e.verdict_provenance,
            e.quality_status AS receipt_quality, s.kind AS signal_kind,
            s.quality_status AS signal_quality, s.evidence_json AS signal_evidence
       FROM inbound_evidence e
       JOIN correspondent c ON c.tenant_id = e.tenant_id
        AND c.sender_domain = e.correspondent_sender_domain
       LEFT JOIN inbound_signal s ON s.tenant_id = e.tenant_id
        AND s.subject_correspondent_domain = c.sender_domain
        AND s.receiving_channel_id = e.receiving_channel_id AND s.observed_at = e.received_at
        AND s.kind = ? AND s.signal_id = e.evidence_id || ':' || s.kind || ':' || c.sender_domain
      WHERE e.tenant_id = ? AND e.evidence_id = ? AND e.receiving_channel_id = ?`,
    )
    .bind(kind, tenantId, receiptId, channelId)
    .first<{ signal_evidence: string | null }>();
}

async function ingest(
  receiptId: string,
  headers: readonly string[],
  send: (body: InboundQueueMessage) => Promise<void>,
  setReject: (reason: string) => void = (reason) => {
    throw new Error(`synthetic copy rejected: ${reason}`);
  },
) {
  const raw = new TextEncoder().encode(
    [
      `From: synthetic-sender@${domain}`,
      `To: synthetic-recipient@${domain}`,
      ...headers,
      "",
      "synthetic-body-marker",
    ].join("\r\n"),
  );
  await handleInboundCopyAtEdge({
    message: {
      from: "envelope-sender@relay.invalid",
      to: `inbound-${token}@${reportingDomain}`,
      raw: new Blob([raw]).stream(),
      rawSize: raw.byteLength,
      setReject,
    },
    env: {
      DB: database(),
      INGEST_QUEUE: { send },
      INBOUND_ANALYSIS_ENABLED: "true",
      INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE: "100",
      INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY: "100",
      INBOUND_ADMISSION_POLICY: {
        reserve: async ({ limits, rawSize }) => ({
          decision: "admit",
          dailyBudget: {
            messages: {
              used: 1,
              limit: limits.tenantCardinalityMessagesPerDay,
              remaining: limits.tenantCardinalityMessagesPerDay - 1,
            },
            bytes: {
              used: rawSize,
              limit: limits.tenantQuotaBytesPerDay,
              remaining: limits.tenantQuotaBytesPerDay - rawSize,
            },
          },
        }),
      },
      REPORTING_DOMAIN: reportingDomain,
      TELEMETRY_SUBJECT_KEY_SECRET: "synthetic-inbound-test-key",
    },
    receivedAt,
    receiptId: () => receiptId,
  });
}
