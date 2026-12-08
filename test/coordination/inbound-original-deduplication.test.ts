import { applyD1Migrations } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";

import { handleInboundCopyAtEdge } from "../../src/ingest/inbound/edge";
import { isInboundCopyMessage, persistInboundCopyMessage } from "../../src/ingest/inbound/queue";
import type { InboundCopyMessage, InboundQueueMessage } from "../../src/ingest/inbound/types";
import {
  createD1InboundEvidenceRetentionDatabase,
  runInboundEvidenceRetention,
} from "../../src/storage/inbound-retention";

const tenant = "synthetic-journal-dedup";
const channelId = "f".repeat(32);
const token = "f".repeat(48);
const receivedAt = "2026-08-27T12:00:00.000Z";
const originalId = "<original-one@sender.invalid>";
const sameSender = "author@sender.invalid";
const reportingDomain = "reports.invalid";
const historicalRoute = {
  tenant: "synthetic-before-dedup",
  channelId: "a".repeat(32),
  token: "a".repeat(48),
};
const historicalTenant = historicalRoute.tenant;
const directRoute = {
  tenant: "synthetic-direct-dedup",
  channelId: "d".repeat(32),
  token: "d".repeat(48),
};
const peerRoute = {
  tenant: "synthetic-peer-dedup",
  channelId: directRoute.channelId,
  token: "e".repeat(48),
};
let beforeUpgrade: Awaited<ReturnType<typeof historicalManifest>>;
const env = {
  get DB(): D1Database {
    if (workerEnv.DB === undefined) throw new Error("Expected the test D1 database");
    return workerEnv.DB;
  },
  get TEST_MIGRATIONS() {
    return workerEnv.TEST_MIGRATIONS;
  },
};

beforeAll(async () => {
  const upgradeIndex = env.TEST_MIGRATIONS.findIndex((migration) =>
    migration.name.startsWith("0096_"),
  );
  if (upgradeIndex === -1) throw new Error("Expected the inbound deduplication migration");
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, upgradeIndex));
  await seedRoute(
    historicalTenant,
    historicalRoute.channelId,
    historicalRoute.token,
    "microsoft-365",
  );
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO correspondent
      (tenant_id, sender_domain, first_seen_at, last_seen_at, observed_count)
      VALUES (?, 'historical.invalid', ?, ?, 2)`).bind(historicalTenant, receivedAt, receivedAt),
    ...["historic-one", "historic-two"].map((receipt) =>
      env.DB.prepare(`INSERT INTO inbound_evidence
      (tenant_id, evidence_id, correspondent_sender_domain, received_at, classification,
        dimensions_json, verdicts_json, verdict_provenance)
      VALUES (?, ?, 'historical.invalid', ?, 'journal-wrapper', '{}', '[]', 'unverified-channel')`).bind(
        historicalTenant,
        receipt,
        receivedAt,
      ),
    ),
  ]);
  beforeUpgrade = await historicalManifest();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(upgradeIndex));
  await seedRoute(tenant, channelId, token, "microsoft-365");
  await seedRoute(directRoute.tenant, directRoute.channelId, directRoute.token, "google-workspace");
  await seedRoute(peerRoute.tenant, peerRoute.channelId, peerRoute.token, "google-workspace");
});

async function historicalManifest() {
  const evidence = await env.DB.prepare(
    "SELECT * FROM inbound_evidence WHERE tenant_id = ? ORDER BY evidence_id",
  )
    .bind(historicalTenant)
    .all();
  const correspondents = await env.DB.prepare(
    "SELECT * FROM correspondent WHERE tenant_id = ? ORDER BY sender_domain",
  )
    .bind(historicalTenant)
    .all();
  return { evidence: evidence.results, correspondents: correspondents.results };
}

async function seedRoute(tenant: string, channelId: string, token: string, provider: string) {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)").bind(
      tenant,
      "Synthetic journal controls",
      receivedAt,
    ),
    env.DB.prepare(
      `INSERT INTO inbound_channel_v2 (
        tenant_id, channel_id, opt_in_state, address_token, provider_path,
        receipt_verification_state, enabled_at, receipt_observed_at, updated_at
      ) VALUES (?, ?, 'enabled', ?, ?, 'unverified', ?, NULL, ?)`,
    ).bind(tenant, channelId, token, provider, receivedAt, receivedAt),
  ]);
}

it("starts on the additive schema without modifying or backfilling pre-existing rows", async () => {
  expect(beforeUpgrade.evidence).toHaveLength(2);
  expect(beforeUpgrade.correspondents).toEqual([expect.objectContaining({ observed_count: 2 })]);
  await expect(historicalManifest()).resolves.toEqual(beforeUpgrade);
  await expect(
    env.DB.prepare("SELECT count(*) AS count FROM inbound_original_receipt WHERE tenant_id = ?")
      .bind(historicalTenant)
      .first(),
  ).resolves.toEqual({ count: 0 });
  // A producer with the legacy Queue payload has no staged HMAC and is still counted.
  const copy = await admit(
    "legacy-queue-receipt",
    journal({ outerId: "legacy", innerId: null }),
    receivedAt,
    historicalRoute,
  );
  await persistInboundCopyMessage(env.DB, copy);
  await expect(historicalManifest()).resolves.toMatchObject({
    evidence: [
      beforeUpgrade.evidence[0],
      beforeUpgrade.evidence[1],
      expect.objectContaining({ evidence_id: "legacy-queue-receipt" }),
    ],
  });
});

it("counts equivalent journal copies once without merging distinct observations", async () => {
  const first = await admit("receipt-1", journal({ outerId: "outer-one" }));
  const equivalent = await admit(
    "receipt-2",
    journal({ outerId: "outer-two", wrapperNote: "Different wrapper length." }),
    "2026-08-27T12:00:01.000Z",
  );
  await persistInboundCopyMessage(env.DB, first);
  await persistInboundCopyMessage(env.DB, equivalent);
  // This is the hosted red assertion: the base writes receipt-2 as a second row.
  await expect(evidenceIds()).resolves.toEqual(["receipt-1"]);
  await expect(correspondents()).resolves.toEqual([{ sender_domain: "sender.invalid", count: 1 }]);

  const differentOriginal = await admit(
    "receipt-3",
    journal({ outerId: "outer-three", innerId: "<original-two@sender.invalid>" }),
  );
  const changedVerdict = await admit("receipt-4", journal({ outerId: "outer-four", dkim: "fail" }));
  const changedAuthor = await admit(
    "receipt-5",
    journal({ outerId: "outer-five", author: "other-author@sender.invalid" }),
  );
  const changedDomain = await admit(
    "receipt-6",
    journal({ outerId: "outer-six", author: "author@other.invalid" }),
  );
  const missing = await admit("receipt-7", journal({ outerId: "outer-six", innerId: null }));
  const malformed = await admit("receipt-8", journal({ outerId: "outer-six", innerId: "broken" }));
  const anotherMissing = await admit("receipt-9", journal({ outerId: "outer-six", innerId: null }));
  const anotherMalformed = await admit(
    "receipt-10",
    journal({ outerId: "outer-six", innerId: "broken" }),
  );
  const ambiguous = await admit(
    "receipt-11",
    journal({ outerId: "outer-six", extraInnerId: originalId }),
  );
  const oversized = `<${"a".repeat(2_048)}@sender.invalid>`;
  const overlong = await admit("receipt-12", journal({ outerId: "outer-six", innerId: oversized }));
  const anotherOverlong = await admit(
    "receipt-13",
    journal({ outerId: "outer-six", innerId: oversized }),
  );
  for (const copy of [
    differentOriginal,
    changedVerdict,
    changedAuthor,
    changedDomain,
    missing,
    malformed,
    anotherMissing,
    anotherMalformed,
    ambiguous,
    overlong,
    anotherOverlong,
    first,
    equivalent,
  ]) {
    await persistInboundCopyMessage(env.DB, copy);
  }

  await expect(evidenceIds()).resolves.toEqual([
    "receipt-1",
    "receipt-10",
    "receipt-11",
    "receipt-12",
    "receipt-13",
    "receipt-3",
    "receipt-4",
    "receipt-5",
    "receipt-6",
    "receipt-7",
    "receipt-8",
    "receipt-9",
  ]);
  await expect(correspondents()).resolves.toEqual([
    { sender_domain: "other.invalid", count: 1 },
    { sender_domain: "sender.invalid", count: 11 },
  ]);
  const evidence = await env.DB.prepare(
    `SELECT evidence_id, header_from_hmac, verdicts_json FROM inbound_evidence
     WHERE tenant_id = ? AND evidence_id IN ('receipt-1', 'receipt-4', 'receipt-5')
     ORDER BY evidence_id`,
  )
    .bind(tenant)
    .all<{ evidence_id: string; header_from_hmac: string; verdicts_json: string }>();
  expect(
    evidence.results.map((row) => [row.evidence_id, JSON.parse(row.verdicts_json)[0].result]),
  ).toEqual([
    ["receipt-1", "pass"],
    ["receipt-4", "fail"],
    ["receipt-5", "pass"],
  ]);
  expect(evidence.results[0]?.header_from_hmac).toMatch(/^[0-9a-f]{64}$/u);
  expect(evidence.results[1]?.header_from_hmac).toBe(evidence.results[0]?.header_from_hmac);
  expect(evidence.results[2]?.header_from_hmac).not.toBe(evidence.results[0]?.header_from_hmac);
});

it("isolates tenants and accepts the same ID outside the fixed receipt-time window", async () => {
  const direct = directCopy();
  const directOne = await admit("direct-one", direct, receivedAt, directRoute);
  const directTwo = await admit("direct-two", direct, "2026-08-27T12:00:01.000Z", directRoute);
  const peer = await admit("direct-one", direct, receivedAt, peerRoute);
  await Promise.all(
    [directOne, directTwo, peer].map((copy) => persistInboundCopyMessage(env.DB, copy)),
  );
  const canonical = await evidenceIds(directRoute.tenant);
  expect(canonical).toHaveLength(1);
  expect(["direct-one", "direct-two"]).toContain(canonical[0]);
  await expect(evidenceIds(peerRoute.tenant)).resolves.toEqual(["direct-one"]);
  await expect(correspondents(directRoute.tenant)).resolves.toEqual([
    { sender_domain: "sender.invalid", count: 1 },
  ]);
  await expect(correspondents(peerRoute.tenant)).resolves.toEqual([
    { sender_domain: "sender.invalid", count: 1 },
  ]);
  const hints = await env.DB.prepare(`SELECT * FROM inbound_original_receipt
    WHERE tenant_id IN (?, ?) ORDER BY tenant_id, receipt_id`)
    .bind(directRoute.tenant, peerRoute.tenant)
    .all<{
      tenant_id: string;
      receipt_id: string;
      observation_hmac: string;
      disposition: string;
    }>();
  const [first, second, other] = hints.results;
  const duplicate = canonical[0] === "direct-one" ? "direct-two" : "direct-one";
  expect(
    hints.results.map(({ tenant_id, receipt_id, disposition }) => [
      tenant_id,
      receipt_id,
      disposition,
    ]),
  ).toEqual([
    [directRoute.tenant, "direct-one", duplicate === "direct-one" ? "duplicate" : "canonical"],
    [directRoute.tenant, "direct-two", duplicate === "direct-two" ? "duplicate" : "canonical"],
    [peerRoute.tenant, "direct-one", "canonical"],
  ]);
  for (const row of hints.results) {
    expect(row.observation_hmac).toMatch(/^[0-9a-f]{64}$/u);
    expect(JSON.stringify([directOne, directTwo, peer])).not.toContain(row.observation_hmac);
  }
  expect(second?.observation_hmac).toBe(first?.observation_hmac);
  expect(other?.observation_hmac).not.toBe(first?.observation_hmac);
  expect(JSON.stringify(hints.results)).not.toContain(originalId);

  // A late-delivered, earlier receipt is still equivalent. Once suppressed,
  // neither it nor a newer copy may extend the canonical comparison window.
  const older = await admit(
    "older-duplicate",
    directCopy(`\r\n\t${originalId}`),
    "2026-08-27T11:59:00.000Z",
    directRoute,
  );
  const bridge = await admit("bridge-duplicate", direct, "2026-08-27T12:15:00.000Z", directRoute);
  const outside = await admit("outside-window", direct, "2026-08-27T12:31:00.000Z", directRoute);
  for (const copy of [older, bridge, outside]) await persistInboundCopyMessage(env.DB, copy);
  await expect(evidenceIds(directRoute.tenant)).resolves.toEqual([...canonical, "outside-window"]);
  await expect(correspondents(directRoute.tenant)).resolves.toEqual([
    { sender_domain: "sender.invalid", count: 2 },
  ]);
});

it("rolls back accounting when a pending receipt fails the evidence ownership guard", async () => {
  const receipt = await admit(
    "ownership-rollback",
    journal({
      outerId: "ownership-wrapper",
      innerId: "<ownership-original@sender.invalid>",
    }),
  );
  const before = await correspondents();
  const hint = () =>
    env.DB.prepare(`SELECT disposition FROM inbound_original_receipt
    WHERE tenant_id = ? AND receipt_id = ?`)
      .bind(tenant, receipt.receiptId)
      .first();

  await expect(
    persistInboundCopyMessage(env.DB, {
      ...receipt,
      receivingChannelId: directRoute.channelId,
    }),
  ).rejects.toThrow("inbound evidence receiving channel must belong to tenant");
  await expect(evidenceIds()).resolves.not.toContain(receipt.receiptId);
  await expect(correspondents()).resolves.toEqual(before);
  await expect(hint()).resolves.toEqual({ disposition: "pending" });

  await persistInboundCopyMessage(env.DB, receipt);
  await expect(evidenceIds()).resolves.toContain(receipt.receiptId);
  await expect(hint()).resolves.toEqual({ disposition: "canonical" });
});

it("keeps replay tombstones across evidence expiry and removes abandoned pending hints", async () => {
  const expiryAt = "2026-07-28T12:00:00.000Z";
  const early = await admit(
    "expiry-first",
    journal({ outerId: "expiry-one", innerId: "<expiry@sender.invalid>" }),
    expiryAt,
  );
  const later = await admit(
    "expiry-duplicate",
    journal({ outerId: "expiry-two", innerId: "<expiry@sender.invalid>" }),
    expiryAt,
  );
  await admit(
    "expiry-pending",
    journal({ outerId: "expiry-three", innerId: "<unsent@sender.invalid>" }),
    expiryAt,
  );
  await persistInboundCopyMessage(env.DB, early);
  await persistInboundCopyMessage(env.DB, later);
  const database = createD1InboundEvidenceRetentionDatabase(env.DB);
  await runInboundEvidenceRetention({
    database,
    now: new Date("2026-07-30T12:00:00.000Z"),
    retentionDays: 1,
  });
  await persistInboundCopyMessage(env.DB, early);
  await persistInboundCopyMessage(env.DB, later);
  await expect(evidenceIds()).resolves.not.toContain("expiry-first");
  await expect(evidenceIds()).resolves.not.toContain("expiry-duplicate");
  const sidecar = () =>
    env.DB.prepare(`SELECT receipt_id, disposition FROM inbound_original_receipt
    WHERE tenant_id = ? AND receipt_id LIKE 'expiry-%' ORDER BY receipt_id`)
      .bind(tenant)
      .all();
  expect((await sidecar()).results).toEqual([
    { receipt_id: "expiry-duplicate", disposition: "duplicate" },
    { receipt_id: "expiry-first", disposition: "canonical" },
    { receipt_id: "expiry-pending", disposition: "pending" },
  ]);
  await runInboundEvidenceRetention({
    database,
    now: new Date("2026-08-27T12:00:00.000Z"),
    retentionDays: 1,
  });
  expect((await sidecar()).results).toEqual([]);
});

async function evidenceIds(forTenant = tenant) {
  const result = await env.DB.prepare(
    "SELECT evidence_id FROM inbound_evidence WHERE tenant_id = ? ORDER BY evidence_id",
  )
    .bind(forTenant)
    .all<{ evidence_id: string }>();
  return result.results.map((row) => row.evidence_id);
}

async function correspondents(forTenant = tenant) {
  const result = await env.DB.prepare(
    "SELECT sender_domain, observed_count AS count FROM correspondent WHERE tenant_id = ? ORDER BY sender_domain",
  )
    .bind(forTenant)
    .all<{ sender_domain: string; count: number }>();
  return result.results;
}

async function admit(
  receiptId: string,
  raw: string,
  at = receivedAt,
  route = { tenant, channelId, token },
): Promise<InboundCopyMessage> {
  const queued: InboundQueueMessage[] = [];
  const bytes = new TextEncoder().encode(raw);
  await handleInboundCopyAtEdge({
    message: {
      to: `inbound-${route.token}@${reportingDomain}`,
      from: "journal-relay@relay.invalid",
      raw: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      rawSize: bytes.byteLength,
      setReject(reason) {
        throw new Error(`Synthetic admission rejected: ${reason}`);
      },
    },
    env: {
      DB: env.DB,
      INGEST_QUEUE: {
        async send(message) {
          queued.push(message);
        },
      },
      INBOUND_ADMISSION_POLICY: {
        async reserve() {
          return {
            decision: "admit",
            dailyBudget: {
              messages: { used: 1, remaining: 100, limit: 101 },
              bytes: { used: 1, remaining: 100, limit: 101 },
            },
          };
        },
      },
      INBOUND_ANALYSIS_ENABLED: "true",
      INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE: "60",
      INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY: "10000",
      REPORTING_DOMAIN: reportingDomain,
      TELEMETRY_SUBJECT_KEY_SECRET: "synthetic-test-key",
    },
    receivedAt: at,
    receiptId: () => receiptId,
  });
  expect(queued).toHaveLength(1);
  const message = queued[0];
  if (!isInboundCopyMessage(message)) throw new Error("Expected an inbound copy");
  expect(message.receivingChannelId).toBe(route.channelId);
  expect(JSON.stringify(message)).not.toContain("original-one");
  expect(JSON.stringify(message)).not.toContain("outer-one");
  return message;
}

function directCopy(messageId = originalId): string {
  return [
    `From: ${sameSender}`,
    "To: recipient@tenant.invalid",
    `Message-ID: ${messageId}`,
    "Authentication-Results: receiver.invalid; dkim=pass",
    "",
    "Synthetic direct original.",
  ].join("\r\n");
}

function journal(input: {
  outerId: string;
  innerId?: string | null;
  extraInnerId?: string;
  author?: string;
  dkim?: "pass" | "fail";
  wrapperNote?: string;
}): string {
  const innerId = input.innerId === undefined ? originalId : input.innerId;
  return [
    "From: journal-relay@relay.invalid",
    `Message-ID: <${input.outerId}@relay.invalid>`,
    'Content-Type: multipart/mixed; boundary="journal-parts"',
    "",
    "--journal-parts",
    "Content-Type: text/plain",
    "",
    input.wrapperNote ?? "Journal note.",
    "--journal-parts",
    "Content-Type: message/rfc822",
    "",
    `From: ${input.author ?? sameSender}`,
    "To: recipient@tenant.invalid",
    ...(innerId === null ? [] : [`Message-ID: ${innerId}`]),
    ...(input.extraInnerId === undefined ? [] : [`Message-ID: ${input.extraInnerId}`]),
    `Authentication-Results: receiver.invalid; dkim=${input.dkim ?? "pass"}`,
    "",
    "Synthetic original body (not read).",
    "--journal-parts--",
    "",
  ].join("\r\n");
}
