import {
  adminSecretsStore,
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  getQueueResult,
  runInDurableObject,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";

import {
  encodeProofText,
  ISSUE_PROOF_SQL,
  PROOF_CONTENT_TYPE,
  PROOF_HEADER,
  PROOF_KIND,
  PROOF_PATH,
  PROOF_PREFIX,
  proofBody,
  proofObjectKey,
  runReleaseIngestProof,
  sha256,
} from "../../src/ingest/release-proof/protocol";
import { releaseProofNamespace } from "../../src/ingest/release-proof/state";
import { isIngestMessage } from "../../src/storage/queue-consumer";
import { copyMigratedDatabase } from "../support/migrated-d1";
import mounted from "./processor.worker";

const runtime = env as Parameters<typeof mounted.fetch>[1] &
  Pick<Cloudflare.Env, "TEST_MIGRATIONS" | "TEST_SCHEMA">;
const state = releaseProofNamespace(runtime.RELEASE_PROOF_STATE);
const origin = "https://public.example.invalid";
const releaseSha = "a".repeat(40);
const deploymentRunId = "101.1";

beforeAll(async () => {
  await copyMigratedDatabase(runtime.DB);
});

async function query(sql: string, values: readonly (string | number)[] = []) {
  return (
    await runtime.DB.prepare(sql)
      .bind(...values)
      .all<Record<string, unknown>>()
  ).results;
}

function post(
  bytes: Uint8Array<ArrayBuffer>,
  permit: string | null,
  {
    path = PROOF_PATH,
    length = bytes.byteLength,
    clientAddress = "192.0.2.1",
    attempt,
  }: { path?: string; length?: number; clientAddress?: string; attempt?: string } = {},
): Promise<Response> {
  const headers = new Headers({
    "content-type": PROOF_CONTENT_TYPE,
    "content-length": String(length),
  });
  if (clientAddress) headers.set("cf-connecting-ip", clientAddress);
  if (permit !== null) headers.set(PROOF_HEADER, permit);
  const request = new Request(new URL(path, origin), { method: "POST", headers, body: bytes });
  return attempt === undefined
    ? SELF.fetch(request)
    : mounted.fetch(request, { ...runtime, OTLP_DEPLOYMENT_RUN_ID: attempt });
}

function tenantEffects() {
  return query(`SELECT (SELECT count(*) FROM report) AS reports,
    (SELECT count(*) FROM ingest_receipt_event) AS receipts,
    (SELECT count(*) FROM ingest_triage) AS triage,
    (SELECT count(*) FROM alert_event) AS alerts,
    (SELECT count(*) FROM pre_resolution_ingest_archive) AS unowned`);
}

it("confirms only the mounted processor receipt after public HTTPS and real Queue enqueue", async () => {
  const before = await tenantEffects();
  let postedId = "";
  await runReleaseIngestProof({
    deploymentRunId,
    releaseSha,
    waitMs: 15_000,
    transport: {
      query,
      async submit(body, permit) {
        postedId = permit.split(".")[0] ?? "";
        const response = await post(body, permit);
        // The hosted red run must reach a successful public enqueue before it fails.
        expect(response.status).toBe(201);
        return response.status;
      },
    },
  });
  const [row] = await query(
    `SELECT proof_id, body_sha256, expires_at, parsed_report_id,
    parsed_policy_count, parsed_success_count, parsed_failure_count
    FROM release_ingest_proof WHERE proof_id = ?`,
    [postedId],
  );
  expect(row).toMatchObject({
    parsed_report_id: postedId,
    parsed_policy_count: 1,
    parsed_success_count: 7,
    parsed_failure_count: 0,
  });
  const key = proofObjectKey(postedId, Number(row?.expires_at));
  const object = await runtime.ARCHIVE.get(key);
  expect(object).not.toBeNull();
  if (object === null) throw new Error("Missing proof archive after a successful receipt");
  expect(await sha256(new Uint8Array(await object.arrayBuffer()))).toBe(row?.body_sha256);
  expect(await runtime.ARCHIVE.head(`${key}.staging`)).toBeNull();
  expect(await tenantEffects()).toEqual(before);
}, 25_000);

it("fails closed on partial markers, invalid authority, hostile bodies and replay", async () => {
  // Separate DB attempts: do not depend on the successful release witness running first.
  const proofId = crypto.randomUUID();
  const bytes = proofBody(proofId);
  const permit = "b".repeat(64);
  const before = await tenantEffects();
  const expiresAt = Date.now() + 60_000;
  const key = proofObjectKey(proofId, expiresAt);
  const attempt = "102.1";
  const credential = `${proofId}.${permit}`;

  expect((await post(bytes, null, { attempt })).status).toBe(400);
  expect((await post(bytes, credential, { attempt, path: "/v1/tls" })).status).toBe(400);
  expect((await post(bytes, credential, { attempt, path: `${PROOF_PATH}&extra=1` })).status).toBe(
    400,
  );
  expect((await post(bytes, credential, { attempt, clientAddress: "" })).status).toBe(429);
  expect((await post(bytes, credential, { attempt })).status).toBe(403);
  const permitDigest = await sha256(encodeProofText(permit));
  await query(ISSUE_PROOF_SQL, [
    proofId,
    attempt,
    releaseSha,
    await sha256(bytes),
    permitDigest,
    expiresAt,
  ]);

  const hostile = encodeProofText('<!DOCTYPE report [<!ENTITY unsafe "synthetic">]><report/>');
  expect((await post(hostile, credential, { attempt })).status).toBe(400);
  expect((await post(new Uint8Array(4097), credential, { attempt })).status).toBe(413);
  expect((await post(bytes, credential, { attempt, length: bytes.byteLength - 1 })).status).toBe(
    400,
  );
  expect((await post(bytes, `${proofId}.${"c".repeat(64)}`, { attempt })).status).toBe(403);
  expect((await post(bytes, credential)).status).toBe(403);
  expect(await runtime.ARCHIVE.head(key)).toBeNull();
  expect(await runtime.ARCHIVE.head(`${key}.staging`)).toBeNull();
  expect(await tenantEffects()).toEqual(before);

  const results = await Promise.all([
    post(bytes, credential, { attempt }),
    post(bytes, credential, { attempt }),
  ]);
  expect(results.map((response) => response.status).sort()).toEqual([201, 403]);
}, 15_000);

it("resumes interrupted mounted five-minute cleanup and bounds orphan reclamation", async () => {
  // The real five-minute handler also runs scheduled exports. Initialise its fixture stores.
  await adminSecretsStore(runtime.WEBHOOK_SIGNING_SECRET_STORE).create(
    "synthetic-scheduled-export-signing-key",
  );
  await adminSecretsStore(runtime.ALERT_CHANNEL_APPROVED_HOSTS_STORE).create("[]");
  const proofId = crypto.randomUUID();
  const expiresAt = Date.now() - 60_000;
  const before = await tenantEffects();
  const bytes = proofBody(proofId);
  const digest = await sha256(bytes);
  const key = proofObjectKey(proofId, expiresAt);
  const stub = state.getByName(proofId);
  await query(ISSUE_PROOF_SQL, [proofId, "101.2", releaseSha, digest, digest, expiresAt]);
  await runtime.ARCHIVE.put(key, bytes);
  await runtime.ARCHIVE.put(`${key}.staging`, bytes);
  await runInDurableObject(stub, async (_instance, storage) => {
    await storage.storage.put("burned-until", expiresAt);
    await storage.storage.setAlarm(Date.now() + 10 * 60_000);
  });
  const interrupted = new Proxy(runtime.DB, {
    get(target, name) {
      if (name === "prepare")
        return (sql: string) => {
          if (sql.startsWith("DELETE FROM release_ingest_proof"))
            throw new Error("interrupted cleanup");
          return target.prepare(sql);
        };
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  async function tick(DB = runtime.DB): Promise<void> {
    const ctx = createExecutionContext();
    try {
      await mounted.scheduled(
        createScheduledController({ cron: "*/5 * * * *" }),
        { ...runtime, DB },
        ctx,
      );
    } finally {
      await waitOnExecutionContext(ctx);
    }
  }

  await expect(tick(interrupted)).rejects.toThrow();
  expect(await runtime.ARCHIVE.head(key)).toBeNull();
  expect(await runtime.ARCHIVE.head(`${key}.staging`)).toBeNull();
  expect(
    await query("SELECT proof_id FROM release_ingest_proof WHERE proof_id = ?", [proofId]),
  ).toEqual([{ proof_id: proofId }]);
  const orphanKeys = Array.from({ length: 33 }, () =>
    proofObjectKey(crypto.randomUUID(), expiresAt),
  );
  // Reappearance models an archive operation that finished after the first sweep.
  for (const orphan of orphanKeys) await runtime.ARCHIVE.put(`${orphan}.staging`, bytes);
  const unrelatedKey = "raw/tlsrpt/2026-01-01/synthetic.json";
  const liveKey = proofObjectKey(crypto.randomUUID(), Date.now() + 60_000);
  await runtime.ARCHIVE.put(unrelatedKey, bytes);
  await runtime.ARCHIVE.put(liveKey, bytes);
  await tick();
  expect(
    await query("SELECT proof_id FROM release_ingest_proof WHERE proof_id = ?", [proofId]),
  ).toEqual([]);
  const page = await runtime.ARCHIVE.list({ prefix: PROOF_PREFIX });
  expect(
    page.objects.filter(({ key }) => orphanKeys.some((orphan) => key === `${orphan}.staging`)),
  ).toHaveLength(1);
  await tick();
  const finalPage = await runtime.ARCHIVE.list({ prefix: PROOF_PREFIX });
  expect(
    finalPage.objects.filter(({ key }) => orphanKeys.some((orphan) => key === `${orphan}.staging`)),
  ).toEqual([]);
  expect(await runtime.ARCHIVE.head(unrelatedKey)).not.toBeNull();
  expect(await runtime.ARCHIVE.head(liveKey)).not.toBeNull();
  expect(
    await runInDurableObject(stub, async (_instance, storage) => ({
      entries: (await storage.storage.list()).size,
      alarm: await storage.storage.getAlarm(),
    })),
  ).toEqual({ entries: 0, alarm: null });

  const pointer = {
    kind: PROOF_KIND,
    proofId,
    expiresAt,
    deploymentRunId: "101.2",
    bodySha256: digest,
  };
  expect(isIngestMessage(pointer)).toBe(false);
  const lateRuntime = { ...runtime, OTLP_DEPLOYMENT_RUN_ID: "101.2" };
  for (const queue of ["ingest-fixture", "ingest-fixture-dlq"]) {
    const batch = createMessageBatch(queue, [
      { id: "expired-proof", timestamp: new Date(), attempts: 1, body: pointer },
    ]);
    const ctx = createExecutionContext();
    await mounted.queue(batch, lateRuntime, ctx);
    expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["expired-proof"]);
  }
  expect(
    await query("SELECT proof_id FROM release_ingest_proof WHERE proof_id = ?", [proofId]),
  ).toEqual([]);
  expect(await tenantEffects()).toEqual(before);
}, 30_000);
