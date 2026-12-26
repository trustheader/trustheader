import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { loadInboundQuality } from "../../src/features/inbound/read-model-quality";
import { pollGraphInbox } from "../../src/ingest/graph";
import {
  createD1InboundEvidenceRetentionDatabase,
  runInboundEvidenceRetention,
} from "../../src/storage/inbound-retention";
import { copyMigratedDatabase } from "../support/migrated-d1";

const tenant = "synthetic-graph";
const channel = "a".repeat(32);
const mailbox = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const outsideMailbox = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";
const directory = mailbox.replace("aaaa", "dddd");
const application = mailbox.replace("aaaa", "cccc");
const config = {
  tenant,
  channel,
  mailbox,
  verifiedMailbox: mailbox,
  negativeFenceVerified: true,
  directory,
  application,
  generation: 1,
  key: btoa("k".repeat(32)),
};
const now = Date.now() + 60000;
const received = new Date(now - 86400000).toISOString();
const claims = {
  tid: directory,
  appid: application,
  aud: "https://graph.microsoft.com",
  roles: ["Mail.ReadBasic.All"],
  exp: now / 1000 + 86400,
};
const token = (data: unknown) =>
  "test." +
  btoa(JSON.stringify(data)).replace(/=+$/u, "").replaceAll("+", "-").replaceAll("/", "_") +
  ".signature";
const db = env.DB;
if (!db) throw new Error("Missing D1 test binding");
const enabled = {
  DB: db,
  DEFAULT_TENANT_ID: tenant,
  GRAPH_INBOUND_ENABLED: "true",
  GRAPH_INBOUND_CONFIG_STORE: { get: async () => JSON.stringify(config) },
  GRAPH_INBOUND_TOKEN_STORE: { get: async () => token(claims) },
};
const endpoint =
  "https://graph.microsoft.com/v1.0/users/" + mailbox + "/mailFolders/inbox/messages/delta";
const next = endpoint + "?$skiptoken=private-next";
const settled = endpoint + "?$deltatoken=private-settled";
const item = {
  id: "private-item",
  receivedDateTime: received,
  internetMessageHeaders: [
    { name: "From", value: "private-local@sender.invalid" },
    { name: "Subject", value: "private-subject" },
    {
      name: "Authentication-Results",
      value:
        "receiver.invalid; dkim=pass header.d=sender.invalid; dmarc=pass header.from=sender.invalid",
    },
    { name: "ARC-Seal", value: "private-seal" },
  ],
};
beforeAll(async () => {
  await copyMigratedDatabase(db);
  await db
    .prepare("INSERT INTO tenant (tenant_id,name,created_at) VALUES (?,?,?)")
    .bind(tenant, "Synthetic", received)
    .run();
  await db
    .prepare(`INSERT INTO inbound_channel_v2 (tenant_id,channel_id,opt_in_state,address_token,provider_path,receipt_verification_state,enabled_at,updated_at)
 VALUES (?,?,'enabled',?,'microsoft-365','unverified',?,?)`)
    .bind(tenant, channel, "a".repeat(48), received, received)
    .run();
});

beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM graph_inbound_cursor WHERE tenant_id = ?").bind(tenant),
    db.prepare("DELETE FROM inbound_evidence WHERE tenant_id = ?").bind(tenant),
    db.prepare("DELETE FROM correspondent WHERE tenant_id = ?").bind(tenant),
  ]);
});

it("never calls Graph without opt-in, a scoped grant and a recorded fence check", async () => {
  const request = vi.fn<typeof fetch>();
  expect(await pollGraphInbox({ DB: db, DEFAULT_TENANT_ID: tenant }, now, request)).toBe(
    "disabled",
  );
  expect(await pollGraphInbox({ ...enabled, GRAPH_INBOUND_ENABLED: "false" }, now, request)).toBe(
    "disabled",
  );
  expect(
    await pollGraphInbox(
      { DB: db, DEFAULT_TENANT_ID: tenant, GRAPH_INBOUND_ENABLED: "true" },
      now,
      request,
    ),
  ).toBe("unavailable");
  for (const change of [
    { negativeFenceVerified: false },
    { mailbox: outsideMailbox },
    { tenant: "foreign" },
  ]) {
    expect(
      await pollGraphInbox(
        {
          ...enabled,
          GRAPH_INBOUND_CONFIG_STORE: { get: async () => JSON.stringify({ ...config, ...change }) },
        },
        now,
        request,
      ),
    ).toBe("unavailable");
  }
  expect(
    await pollGraphInbox(
      {
        ...enabled,
        GRAPH_INBOUND_TOKEN_STORE: { get: async () => token({ ...claims, roles: ["Mail.Read"] }) },
      },
      now,
      request,
    ),
  ).toBe("unavailable");
  expect(request).not.toHaveBeenCalled();
});

it.each([
  {
    refusal: "a continuation into another mailbox",
    value: [item],
    link: next.replace(mailbox, outsideMailbox),
  },
  {
    refusal: "a message body returned with valid evidence",
    value: [item, { ...item, id: "body-item", body: { content: "private-message-body" } }],
    link: next,
  },
])("refuses $refusal without saving the page", async ({ value, link }) => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ value, "@odata.nextLink": link }));

  expect(await pollGraphInbox(enabled, now, request)).toBe("unavailable");
  expect(request).toHaveBeenCalledOnce();
  const requested = new URL(String(request.mock.calls[0]?.[0]));
  expect(requested.origin + requested.pathname).toBe(endpoint);
  expect(await db.prepare("SELECT * FROM inbound_evidence").first()).toBeNull();
  expect(await db.prepare("SELECT * FROM correspondent").first()).toBeNull();
  expect(await db.prepare("SELECT checkpoint FROM graph_inbound_cursor").first()).toEqual({
    checkpoint: null,
  });
});

it("persists only reduced evidence, replays safely, respects throttles and expires receipts", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        value: [item, { ...item, id: "other", bodyPreview: null }],
        "@odata.nextLink": next,
      }),
    )
    .mockResolvedValueOnce(Response.json({ value: [item], "@odata.nextLink": next }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "900" } }))
    .mockResolvedValueOnce(Response.json({ value: [item], "@odata.deltaLink": settled }))
    .mockResolvedValueOnce(Response.json({ value: [], "@odata.deltaLink": settled }));
  const poll = (minutes: number) => pollGraphInbox(enabled, now + minutes * 60000, request);
  expect(await poll(0)).toBe("unavailable");
  expect(await db.prepare("SELECT * FROM inbound_evidence").first()).toBeNull();
  expect(await poll(5)).toBe("recorded");
  const initial = new URL(String(request.mock.calls[1]?.[0]));
  expect(initial.origin + initial.pathname).toBe(endpoint);
  expect(initial.searchParams.get("$select")).toBe("id,receivedDateTime,internetMessageHeaders");
  expect([...initial.searchParams.keys()].sort()).toEqual(["$filter", "$select"]);
  expect(request.mock.calls[1]?.[1]).toMatchObject({ redirect: "error", method: "GET" });
  expect(await poll(10)).toBe("throttled");
  expect(await poll(20)).toBe("skipped");
  expect(await poll(26)).toBe("recorded");
  expect(await poll(32)).toBe("recorded");
  expect(request.mock.calls.slice(2).map((call) => call[0])).toEqual([next, next, settled]);
  const evidence = await db.prepare("SELECT * FROM inbound_evidence").all();
  expect(evidence.results).toEqual([
    expect.objectContaining({
      correspondent_sender_domain: "sender.invalid",
      received_at: received,
      receiving_channel_id: channel,
      verdict_provenance: "unverified-channel",
      quality_status: null,
    }),
  ]);
  expect(JSON.parse(String(evidence.results[0]?.verdicts_json))).toEqual([
    { method: "dkim", result: "pass", provenance: "unverified-channel" },
    { method: "dmarc", result: "pass", provenance: "unverified-channel" },
  ]);
  expect(await loadInboundQuality(db, tenant)).toMatchObject({
    eligiblePass: 0,
    eligibleFail: 0,
    excludedCount: 1,
    tenantScore: null,
  });
  expect(await db.prepare("SELECT observed_count FROM correspondent").first()).toEqual({
    observed_count: 1,
  });
  const cursor = await db.prepare("SELECT * FROM graph_inbound_cursor").first();
  expect(JSON.stringify([evidence.results, cursor])).not.toMatch(
    /private-|signature|receiver\.invalid|graph\.microsoft/,
  );
  await runInboundEvidenceRetention({
    database: createD1InboundEvidenceRetentionDatabase(db),
    now: new Date(now + 32 * 86400000),
  });
  expect(await db.prepare("SELECT * FROM inbound_evidence").first()).toBeNull();
});

it("rolls back the whole page when the checkpoint is withdrawn mid-request", async () => {
  const request = vi.fn<typeof fetch>(async () => {
    await db.prepare("DELETE FROM graph_inbound_cursor WHERE tenant_id = ?").bind(tenant).run();
    return Response.json({ value: [item], "@odata.deltaLink": settled });
  });
  expect(await pollGraphInbox(enabled, now, request)).toBe("unavailable");
  expect(request).toHaveBeenCalledOnce();
  expect(await db.prepare("SELECT * FROM inbound_evidence").first()).toBeNull();
  expect(await db.prepare("SELECT * FROM correspondent").first()).toBeNull();
});

it("advances past missing, duplicate and malformed senders without losing a valid sibling", async () => {
  const malformed = [
    [],
    [{ name: "From", value: "not-an-address" }],
    [item.internetMessageHeaders[0], item.internetMessageHeaders[0]],
  ].map((fields, i) => ({
    ...item,
    id: "bad-" + i,
    internetMessageHeaders: [...fields, { name: "Subject", value: "private" }],
  }));
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ value: [...malformed, item], "@odata.nextLink": next }))
    .mockResolvedValueOnce(Response.json({ value: [], "@odata.deltaLink": settled }));
  const scope = {
    ...enabled,
    GRAPH_INBOUND_CONFIG_STORE: { get: async () => JSON.stringify({ ...config, generation: 2 }) },
  };
  expect(await pollGraphInbox(scope, now, request)).toBe("recorded-with-unassessable");
  expect(await pollGraphInbox(scope, now + 600000, request)).toBe("recorded");
  expect(request.mock.calls[1]?.[0]).toBe(next);
  expect(
    (
      await db
        .prepare("SELECT correspondent_sender_domain FROM inbound_evidence WHERE tenant_id=?")
        .bind(tenant)
        .all()
    ).results,
  ).toEqual([{ correspondent_sender_domain: "sender.invalid" }]);
});

it("keeps both ends of the correspondent history when Graph backfills out of order", async () => {
  const oldest = new Date(now - 20 * 86400000).toISOString();
  const newest = new Date(now - 300000).toISOString();
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json({
      value: [newest, oldest, received].map((receivedDateTime, i) => ({
        ...item,
        receivedDateTime,
        id: "backfill-" + i,
        internetMessageHeaders: [{ name: "From", value: "author@history.invalid" }],
      })),
      "@odata.deltaLink": settled,
    }),
  );
  const scope = {
    ...enabled,
    GRAPH_INBOUND_CONFIG_STORE: { get: async () => JSON.stringify({ ...config, generation: 3 }) },
  };
  expect(await pollGraphInbox(scope, now, request)).toBe("recorded");
  expect(
    await db
      .prepare(
        "SELECT first_seen_at,last_seen_at,observed_count FROM correspondent WHERE tenant_id=? AND sender_domain='history.invalid'",
      )
      .bind(tenant)
      .first(),
  ).toEqual({ first_seen_at: oldest, last_seen_at: newest, observed_count: 3 });
});

it("verifies a canonical OData folder key against the approved mailbox Inbox", async () => {
  const link = next.replace("mailFolders/inbox", "mailfolders('FolderABC')");
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ value: [], "@odata.nextLink": link }))
    .mockResolvedValueOnce(Response.json({ id: "FolderABC" }))
    .mockResolvedValueOnce(Response.json({ value: [], "@odata.deltaLink": settled }));
  expect(await pollGraphInbox(enabled, now, request)).toBe("recorded");
  expect(request.mock.calls[1]?.[0]).toBe(endpoint.replace("/messages/delta", "?$select=id"));
  expect(await pollGraphInbox(enabled, now + 300000, request)).toBe("recorded");
  expect(request.mock.calls[2]?.[0]).toBe(link);
});

it("refuses a different folder even if the mailbox matches", async () => {
  const link = next.replace("mailFolders/inbox", "mailfolders('Other')");
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ value: [item], "@odata.nextLink": link }))
    .mockResolvedValueOnce(Response.json({ id: "FolderABC" }));
  expect(await pollGraphInbox(enabled, now, request)).toBe("unavailable");
  expect(
    await db.prepare("SELECT checkpoint FROM graph_inbound_cursor").first("checkpoint"),
  ).toBeNull();
});

it.each([410, 404])(
  "pauses expired checkpoints on %i until the approved generation changes",
  async (status) => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ value: [], "@odata.deltaLink": settled }))
      .mockResolvedValueOnce(Response.json({ error: { code: "SyncStateNotFound" } }, { status }))
      .mockResolvedValueOnce(Response.json({ value: [], "@odata.deltaLink": settled }));
    expect(await pollGraphInbox(enabled, now, request)).toBe("recorded");
    expect(await pollGraphInbox(enabled, now + 300000, request)).toBe("reset-required");
    expect(await pollGraphInbox(enabled, now + 600000, request)).toBe("skipped");
    expect(request).toHaveBeenCalledTimes(2);
    const reset = {
      ...enabled,
      GRAPH_INBOUND_CONFIG_STORE: { get: async () => JSON.stringify({ ...config, generation: 2 }) },
    };
    expect(await pollGraphInbox(reset, now + 900000, request)).toBe("recorded");
    expect(String(request.mock.calls[2]?.[0])).toContain("$filter=");
  },
);

it("respects Retry-After while verifying the Inbox identity", async () => {
  const link = next.replace("mailFolders/inbox", "mailFolders/FolderABC");
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ value: [], "@odata.nextLink": link }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "900" } }));
  expect(await pollGraphInbox(enabled, now, request)).toBe("throttled");
  expect(await pollGraphInbox(enabled, now + 600000, request)).toBe("skipped");
  expect(request).toHaveBeenCalledTimes(2);
});
