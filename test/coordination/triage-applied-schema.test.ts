import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";

import type { IngestMessage } from "../../src/shared/types";
import { createProcessorHandler } from "../../src/workers/processor";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

beforeAll(async () => {
  await applyD1Migrations(database(), env.TEST_MIGRATIONS);
  await database()
    .prepare("INSERT OR IGNORE INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .bind("triage-applied-schema", "Triage applied schema", "2026-08-24T00:00:00.000Z")
    .run();
});

it("dead-letters a domain-keyed operator upload with missing storage fields", async () => {
  const token = "a".repeat(48);
  await database()
    .prepare(
      `INSERT INTO monitored_domain
      (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
     VALUES (?, ?, ?, 'central', ?, 1)`,
    )
    .bind("triage-applied-schema", "example.invalid", "2026-08-24T00:00:00.000Z", token)
    .run();
  await database()
    .prepare(
      `INSERT INTO ingest_address
      (tenant_id, policy_domain, ingest_mode, address_kind, address_key,
       state, created_at, updated_at)
     VALUES (?, ?, 'central', 'central-token', ?, 'active', ?, ?)`,
    )
    .bind(
      "triage-applied-schema",
      "example.invalid",
      token,
      "2026-08-24T00:00:00.000Z",
      "2026-08-24T00:00:00.000Z",
    )
    .run();
  const r2Key = "raw/dmarc-aggregate/2026-08-24/triage-applied-schema.xml";
  const payload = new TextEncoder().encode(`<feedback>
    <report_metadata><org_name>Synthetic Reporter</org_name><report_id>triage-applied-schema</report_id><date_range><begin>1786924800</begin><end>1787011200</end></date_range></report_metadata>
    <policy_published><domain>example.invalid</domain><p>none</p></policy_published>
    <record><row><source_ip>192.0.2.1</source_ip><count>1</count><policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row><identifiers><header_from>example.invalid</header_from></identifiers><auth_results/></record>
  </feedback>`);
  await required(env.ARCHIVE).put(r2Key, payload);
  const message: IngestMessage = {
    tenantId: "triage-applied-schema",
    r2Key,
    reportTypeHint: "dmarc-aggregate",
    envelopeFrom: "operator-upload@invalid",
    envelopeTo: `${token}@${required(env.REPORTING_DOMAIN)}`,
    messageId: null,
    receivedAt: "2026-08-24T00:00:00.000Z",
    rawSize: payload.byteLength,
    sha256: "a".repeat(64),
    ingestOrigin: "operator-upload",
  };
  const deadLetters: unknown[] = [];
  const handler = createProcessorHandler({
    deadLetterSink: () => ({
      send(envelope) {
        deadLetters.push(envelope);
        return Promise.resolve();
      },
    }),
  });
  const queuedMessage = {
    id: crypto.randomUUID(),
    timestamp: new Date("2026-08-24T00:00:00.000Z"),
    body: message,
    attempts: 1,
    ack: vi.fn(),
    retry: vi.fn(),
  } satisfies Message<IngestMessage>;

  const scheduleNextRun = vi.fn(async () => undefined);
  const getByName = vi.fn(() => ({ scheduleNextRun }));
  await handler.queue(
    {
      queue: "dmarc-reporties-ingest",
      messages: [queuedMessage],
      metadata: { metrics: { backlogCount: 1, backlogBytes: payload.byteLength } },
      ackAll: vi.fn(),
      retryAll: vi.fn(),
    },
    {
      ...env,
      TENANT_COORDINATOR: { getByName },
      DB: database(),
      ARCHIVE: required(env.ARCHIVE),
      TELEMETRY_SUBJECT_KEY_SECRET_STORE: {
        get: () => Promise.resolve("synthetic-test-only-subject-key"),
      },
    } as unknown as Cloudflare.ProcessorEnv,
  );

  expect(getByName).toHaveBeenCalledWith("triage-applied-schema");
  expect(scheduleNextRun).toHaveBeenCalledWith("alert-evaluation", expect.any(Number), "ingest");
  expect(queuedMessage.ack).toHaveBeenCalledOnce();
  expect(queuedMessage.retry).not.toHaveBeenCalled();
  expect(deadLetters).toEqual([
    expect.objectContaining({
      failure: expect.objectContaining({ code: "broken-invariant" }),
    }),
  ]);
  await expect(
    database()
      .prepare(
        "SELECT policy_domain, error_code FROM ingest_triage WHERE tenant_id = ? AND r2_key = ?",
      )
      .bind("triage-applied-schema", r2Key)
      .first(),
  ).resolves.toMatchObject({
    policy_domain: "example.invalid",
    error_code: "broken-invariant",
  });
});

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required test binding is missing");
  return value;
}

function database(): D1Database {
  return required(env.DB);
}
