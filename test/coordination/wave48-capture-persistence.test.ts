import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { inboundAdmissionCorrespondentKey } from "../../src/ingest/inbound/admission";
import { createD1InboundCaptureStore } from "../../src/ingest/inbound/capture";
import { createD1InboundCaptureWindowStore } from "../../src/features/inbound/capture-window";
import { handleInboundCopyAtEdge } from "../../src/ingest/inbound/edge";
import { isInboundCopyMessage, persistInboundCopyMessage } from "../../src/ingest/inbound/queue";
import type { InboundCopyMessage, InboundQueueMessage } from "../../src/ingest/inbound/types";

const tenantId = "wave48-capture-control";
const token = "b".repeat(48);
const expiredTenantId = "wave51-capture-expired-control";
const expiredToken = "c".repeat(48);
const reportingDomain = "reports.invalid";
const admissionKeyPrefix = inboundAdmissionCorrespondentKey("a".repeat(64)).split(
  "a".repeat(64),
)[0];

afterEach(() => vi.restoreAllMocks());

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

beforeAll(async () => {
  const database = required(env.DB);
  await applyD1Migrations(database, env.TEST_MIGRATIONS);
  await seedInboundTenant(database, tenantId, "d".repeat(32), token);
  await seedInboundTenant(database, expiredTenantId, "e".repeat(32), expiredToken);
});

async function seedInboundTenant(
  database: D1Database,
  tenant: string,
  channelId: string,
  addressToken: string,
) {
  await database.batch([
    database
      .prepare("INSERT OR IGNORE INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
      .bind(tenant, "Synthetic capture control", "2026-09-07T00:00:00.000Z"),
    database
      .prepare(
        `INSERT OR IGNORE INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
         VALUES (?, ?, ?, 'central', ?, 1)`,
      )
      .bind(tenant, "tenant.invalid", "2026-09-07T00:00:00.000Z", "synthetic-token"),
    database
      .prepare(
        `INSERT OR IGNORE INTO inbound_channel_v2 (
          tenant_id, channel_id, opt_in_state, address_token, provider_path,
          receipt_verification_state, enabled_at, receipt_observed_at, updated_at
        ) VALUES (?, ?, 'enabled', ?, 'microsoft-365', 'unverified', ?, NULL, ?)`,
      )
      .bind(
        tenant,
        channelId,
        addressToken,
        "2026-09-07T00:00:00.000Z",
        "2026-09-07T00:00:00.000Z",
      ),
  ]);
}

describe("wave 48 inbound capture D1 control", () => {
  it("distinguishes persisted route captures from the structural guard before capture persistence", async () => {
    const logs = vi.spyOn(console, "log");
    const database = required(env.DB);
    const receivedAt = new Date().toISOString();
    await openCaptureWindow(tenantId, receivedAt);

    const direct = await deliverAndPersist({
      raw: directCopy(),
      receiptId: "wave48-capture-direct",
      receivedAt,
      tenantId,
      token,
    });
    const wrapped = await deliverAndPersist({
      raw: journalWrapper(),
      receiptId: "wave48-capture-wrapped",
      receivedAt,
      tenantId,
      token,
    });

    expect(direct.capture).toBeDefined();
    expect(wrapped.capture).toBeDefined();
    const persisted = await database
      .prepare(
        `SELECT structure_json FROM inbound_capture
         WHERE tenant_id = ?
         ORDER BY captured_at ASC, id ASC`,
      )
      .bind(tenantId)
      .all<{ structure_json: string }>();
    expect(persisted.results.map(({ structure_json }) => JSON.parse(structure_json))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ selectedHeaderBoundary: "outer", wrapper: "direct" }),
        expect.objectContaining({
          selectedHeaderBoundary: "embedded",
          wrapper: "multipart-message-rfc822",
        }),
      ]),
    );

    const overlong = await deliverAndPersist({
      raw: overlongDirectCopy(),
      receiptId: "wave48-capture-overlong",
      receivedAt,
      tenantId,
      token,
    });
    expect(overlong.capture).toBeUndefined();

    await expect(
      database
        .prepare("SELECT count(*) AS count FROM inbound_evidence WHERE tenant_id = ?")
        .bind(tenantId)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 3 });
    await expect(
      database
        .prepare("SELECT count(*) AS count FROM inbound_capture WHERE tenant_id = ?")
        .bind(tenantId)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 2 });
    const events = logs.mock.calls.flatMap(([line]) => {
      if (typeof line !== "string") return [];
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
    expect(events.filter((event) => event.event === "inbound-capture-queue-observation")).toEqual([
      { event: "inbound-capture-queue-observation", capturePresent: true },
      { event: "inbound-capture-queue-observation", capturePresent: true },
      { event: "inbound-capture-queue-observation", capturePresent: false },
    ]);
    expect(events.filter((event) => event.event === "inbound-capture-storage-outcome")).toEqual([
      { event: "inbound-capture-storage-outcome", outcome: "insert-completed" },
      { event: "inbound-capture-storage-outcome", outcome: "insert-completed" },
    ]);
    logs.mockRestore();
  });

  it("keeps normal evidence after actual D1 expiry, then persists after valid retired-window renewal", async () => {
    const database = required(env.DB);
    const receivedAt = new Date(Date.now() - 10 * 60 * 1_000).toISOString();
    await insertCaptureWindow(
      expiredTenantId,
      new Date(Date.parse(receivedAt) - 1_000).toISOString(),
      new Date(Date.parse(receivedAt) + 60_000).toISOString(),
    );
    const beforeEvidence = await countRows(database, expiredTenantId, "inbound_evidence");
    const beforeCapture = await countRows(database, expiredTenantId, "inbound_capture");
    const queued = await admitWithoutPersistence({
      raw: directCopy(),
      receiptId: "wave48-capture-expired",
      receivedAt,
      tenantId: expiredTenantId,
      token: expiredToken,
    });
    expect(queued.capture).toBeDefined();

    await persistInboundCopyMessage(
      database,
      queued,
      undefined,
      createD1InboundCaptureStore(database),
    );

    await expect(countRows(database, expiredTenantId, "inbound_evidence")).resolves.toBe(
      beforeEvidence + 1,
    );
    await expect(countRows(database, expiredTenantId, "inbound_capture")).resolves.toBe(
      beforeCapture,
    );

    const renewedAt = new Date();
    await expect(
      createD1InboundCaptureWindowStore(database).open({
        tenantId: expiredTenantId,
        openedBy: "synthetic-operator",
        durationSeconds: 60,
        now: renewedAt,
      }),
    ).resolves.toMatchObject({ state: "active" });
    const restored = await deliverAndPersist({
      raw: directCopy(),
      receiptId: "wave48-capture-restored",
      receivedAt: renewedAt.toISOString(),
      tenantId: expiredTenantId,
      token: expiredToken,
    });
    expect(restored.capture).toBeDefined();
    await expect(countRows(database, expiredTenantId, "inbound_capture")).resolves.toBe(
      beforeCapture + 1,
    );
  });
});

async function deliverAndPersist(input: {
  readonly raw: string;
  readonly receiptId: string;
  readonly receivedAt: string;
  readonly tenantId: string;
  readonly token: string;
}) {
  const message = await admitWithoutPersistence(input);
  await persistInboundCopyMessage(
    required(env.DB),
    message,
    undefined,
    createD1InboundCaptureStore(required(env.DB)),
  );
  return message;
}

async function admitWithoutPersistence(input: {
  readonly raw: string;
  readonly receiptId: string;
  readonly receivedAt: string;
  readonly tenantId: string;
  readonly token: string;
}): Promise<InboundCopyMessage> {
  const queued: InboundQueueMessage[] = [];
  await handleInboundCopyAtEdge({
    message: {
      to: `inbound-${input.token}@${reportingDomain}`,
      raw: stream(input.raw),
      rawSize: new TextEncoder().encode(input.raw).byteLength,
      setReject(reason) {
        throw new Error(`synthetic control rejected: ${reason}`);
      },
    },
    env: {
      DB: required(env.DB),
      INGEST_QUEUE: { send: async (message) => void queued.push(message) },
      INBOUND_ANALYSIS_ENABLED: "true",
      INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE: "100",
      INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY: "100",
      INBOUND_ADMISSION_POLICY: {
        reserve: async (reservation) => {
          expect(reservation.tenantId).toBe(input.tenantId);
          expect(
            reservation.correspondentKey.startsWith(admissionKeyPrefix ?? "inbound-admission-v1:"),
          ).toBe(true);
          return {
            decision: "admit",
            dailyBudget: {
              messages: { used: 1, limit: 100, remaining: 99 },
              bytes: {
                used: reservation.rawSize,
                limit: reservation.limits.tenantQuotaBytesPerDay,
                remaining: reservation.limits.tenantQuotaBytesPerDay - reservation.rawSize,
              },
            },
          };
        },
      },
      REPORTING_DOMAIN: reportingDomain,
      TELEMETRY_SUBJECT_KEY_SECRET: "synthetic-wave48-admission-key",
    },
    receivedAt: input.receivedAt,
    receiptId: () => input.receiptId,
  });

  expect(queued).toHaveLength(1);
  const message = queued[0];
  if (!isInboundCopyMessage(message))
    throw new Error("synthetic control did not queue an inbound copy");
  return message;
}

async function openCaptureWindow(tenant: string, receivedAt: string): Promise<void> {
  const received = new Date(receivedAt);
  await insertCaptureWindow(
    tenant,
    new Date(received.getTime() - 1_000).toISOString(),
    new Date(received.getTime() + 5 * 60 * 1_000).toISOString(),
  );
}

async function insertCaptureWindow(
  tenant: string,
  openedAt: string,
  expiresAt: string,
): Promise<void> {
  await required(env.DB)
    .prepare(
      `INSERT OR IGNORE INTO inbound_capture_window (
        tenant_id, opened_at, expires_at, opened_by, retired_at
      ) VALUES (?, ?, ?, ?, NULL)`,
    )
    .bind(tenant, openedAt, expiresAt, "synthetic-operator")
    .run();
}

async function countRows(
  database: D1Database,
  tenant: string,
  table: "inbound_evidence" | "inbound_capture",
) {
  const result = await database
    .prepare(`SELECT count(*) AS count FROM ${table} WHERE tenant_id = ?`)
    .bind(tenant)
    .first<{ count: number }>();
  if (result === null) throw new Error("synthetic control count missing");
  return result.count;
}

function directCopy(): string {
  return [
    "From: sender@source.invalid",
    "To: recipient@tenant.invalid",
    "Authentication-Results: receiver.invalid; spf=pass",
    "",
    "synthetic body",
  ].join("\r\n");
}

function journalWrapper(): string {
  return [
    "Content-Type: multipart/mixed; boundary=wave48",
    "",
    "--wave48",
    "Content-Type: message/rfc822",
    "",
    "From: sender@source.invalid",
    "To: recipient@tenant.invalid",
    "Authentication-Results: receiver.invalid; spf=pass",
    "",
    "synthetic body",
  ].join("\r\n");
}

function overlongDirectCopy(): string {
  const approvedNames = [
    "Authentication-Results",
    "Received-SPF",
    "ARC-Authentication-Results",
    "ARC-Seal",
    "List-Id",
  ];
  const alternatingHeaders = Array.from({ length: 50 }, (_, index) => [
    `${approvedNames[index % approvedNames.length]}: bounded`,
    `X-Shape-${String(index)}: bounded`,
  ]).flat();
  return [
    "From: sender@source.invalid",
    "To: recipient@tenant.invalid",
    "Authentication-Results: receiver.invalid; spf=pass",
    ...alternatingHeaders,
    "",
    "synthetic body",
  ].join("\r\n");
}

function stream(value: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(value));
      controller.close();
    },
  });
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required test binding is missing");
  return value;
}
