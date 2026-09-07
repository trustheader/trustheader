import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { inboundAdmissionCorrespondentKey } from "../../src/ingest/inbound/admission";
import { createD1InboundCaptureStore } from "../../src/ingest/inbound/capture";
import { handleInboundCopyAtEdge } from "../../src/ingest/inbound/edge";
import { isInboundCopyMessage, persistInboundCopyMessage } from "../../src/ingest/inbound/queue";
import type { InboundQueueMessage } from "../../src/ingest/inbound/types";

const tenantId = "wave48-capture-control";
const token = "b".repeat(48);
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
  await database.batch([
    database
      .prepare("INSERT OR IGNORE INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
      .bind(tenantId, "Wave 48 synthetic capture control", "2026-09-07T00:00:00.000Z"),
    database
      .prepare(
        `INSERT OR IGNORE INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
         VALUES (?, ?, ?, 'central', ?, 1)`,
      )
      .bind(tenantId, "tenant.invalid", "2026-09-07T00:00:00.000Z", "synthetic-token"),
    database
      .prepare(
        `INSERT OR IGNORE INTO inbound_channel (
          tenant_id, opt_in_state, address_token, provider_path,
          receipt_verification_state, enabled_at, receipt_observed_at, updated_at
        ) VALUES (?, 'enabled', ?, 'microsoft-365', 'unverified', ?, NULL, ?)`,
      )
      .bind(tenantId, token, "2026-09-07T00:00:00.000Z", "2026-09-07T00:00:00.000Z"),
  ]);
});

describe("wave 48 inbound capture D1 control", () => {
  it("distinguishes persisted route captures from the structural guard before capture persistence", async () => {
    const logs = vi.spyOn(console, "log");
    const database = required(env.DB);
    const receivedAt = new Date().toISOString();
    const captureMode = activeCaptureMode(receivedAt);

    const direct = await deliverAndPersist({
      raw: directCopy(),
      receiptId: "wave48-capture-direct",
      receivedAt,
      captureMode,
    });
    const wrapped = await deliverAndPersist({
      raw: journalWrapper(),
      receiptId: "wave48-capture-wrapped",
      receivedAt,
      captureMode,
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
      captureMode,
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
});

async function deliverAndPersist(input: {
  readonly raw: string;
  readonly receiptId: string;
  readonly receivedAt: string;
  readonly captureMode: string;
}) {
  const queued: InboundQueueMessage[] = [];
  await handleInboundCopyAtEdge({
    message: {
      to: `inbound-${token}@${reportingDomain}`,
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
      INBOUND_CAPTURE_MODE: input.captureMode,
      INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE: "100",
      INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY: "100",
      INBOUND_ADMISSION_POLICY: {
        reserve: async (reservation) => {
          expect(reservation.tenantId).toBe(tenantId);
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
  await persistInboundCopyMessage(
    required(env.DB),
    message,
    undefined,
    createD1InboundCaptureStore(required(env.DB)),
  );
  return message;
}

function activeCaptureMode(receivedAt: string): string {
  const received = new Date(receivedAt);
  const issuedAt = new Date(received.getTime() - 1_000).toISOString();
  const expiresAt = new Date(received.getTime() + 5 * 60 * 1_000).toISOString();
  return `tenant=${tenantId};issued=${issuedAt};expires=${expiresAt}`;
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
  return [
    "From: sender@source.invalid",
    "To: recipient@tenant.invalid",
    "Authentication-Results: receiver.invalid; spf=pass",
    ...Array.from({ length: 94 }, () => "X-Shape: bounded"),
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
