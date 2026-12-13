import { readBoundedResponseText } from "../../shared/bounded-response";
import { untracedFetch } from "../../shared/fetcher";
import { extractVerdicts } from "../inbound/queue";
import { writeInboundEvidence } from "../inbound/repository";
import type { InboundCopyMessage } from "../inbound/types";
import { initialUrl, readGraphPage } from "./page";

interface GraphEnvironment {
  DB: D1Database;
  DEFAULT_TENANT_ID: string;
  GRAPH_INBOUND_ENABLED?: string;
  GRAPH_INBOUND_CONFIG_STORE?: { get(): Promise<string> };
  GRAPH_INBOUND_TOKEN_STORE?: { get(): Promise<string> };
}

const encoder = new TextEncoder();
const guid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function configuration(env: GraphEnvironment, now: number) {
  if (!env.GRAPH_INBOUND_CONFIG_STORE || !env.GRAPH_INBOUND_TOKEN_STORE) return null;
  const config = JSON.parse(await env.GRAPH_INBOUND_CONFIG_STORE.get());
  const { tenant, channel, directory, application, mailbox, generation, key, verifiedMailbox } =
    config;
  if (
    typeof tenant !== "string" ||
    !tenant ||
    typeof channel !== "string" ||
    tenant !== env.DEFAULT_TENANT_ID ||
    !/^[a-f0-9]{32}$/u.test(channel) ||
    ![directory, application, mailbox].every(
      (value) => typeof value === "string" && guid.test(value),
    ) ||
    verifiedMailbox !== mailbox ||
    config.negativeFenceVerified !== true ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    typeof key !== "string" ||
    atob(key).length !== 32
  )
    return null;

  // A protected external issuer supplies a short-lived app token. These checks only
  // narrow the grant. Graph authenticates it and enforces the provider mailbox policy.
  const token = await env.GRAPH_INBOUND_TOKEN_STORE.get();
  const payload = token.split(".")[1];
  if (!payload || token.length > 16384 || !/^[\w-]+\.[\w-]+\.[\w-]+$/u.test(token)) return null;
  const claims = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/")));
  if (
    claims.tid !== directory ||
    (claims.azp ?? claims.appid) !== application ||
    !["https://graph.microsoft.com", "00000003-0000-0000-c000-000000000000"].includes(claims.aud) ||
    !Number.isFinite(claims.exp) ||
    claims.exp * 1000 <= now ||
    ("nbf" in claims && (!Number.isFinite(claims.nbf) || claims.nbf * 1000 > now)) ||
    "scp" in claims ||
    !Array.isArray(claims.roles) ||
    claims.roles.length !== 1 ||
    claims.roles[0] !== "Mail.ReadBasic.All"
  )
    return null;

  const identity = JSON.stringify([tenant, channel, directory, application, mailbox, "Inbox"]);
  const scope = encoder.encode(JSON.stringify([identity, generation, "v1"]));
  const signing = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(atob(key), (c) => c.charCodeAt(0)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sign = (text: string) => crypto.subtle.sign("HMAC", signing, encoder.encode(text));
  const cipher = await crypto.subtle.importKey("raw", await sign("cursor"), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  return {
    tenant,
    channel,
    token,
    scope,
    cipher,
    scopeHash: hex(await crypto.subtle.digest("SHA-256", scope)),
    endpoint:
      "https://graph.microsoft.com/v1.0/users/" + mailbox + "/mailFolders/inbox/messages/delta",
    receipt: async (id: string) => hex(await sign(JSON.stringify(["graph-item", identity, id]))),
  };
}

export function retryAt(header: string | null, now: number) {
  const floor = now + 300_000;
  if (!header) return floor;
  if (/^\d+$/u.test(header))
    return Math.max(floor, Math.min(Number.MAX_SAFE_INTEGER, now + Number(header) * 1000));
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(floor, date) : floor;
}

class GraphThrottled extends Error {}

async function invalidCheckpoint(response: Response) {
  if (response.status === 410) return true;
  if (response.status !== 400 && response.status !== 404) return false;
  const body = JSON.parse(await readBoundedResponseText(response, 16384, "Invalid Graph error"));
  return ["SyncStateNotFound", "ErrorInvalidSyncStateData", "ErrorSyncStateNotFound"].includes(
    body?.error?.code,
  );
}

/** Pull one page per five-minute tick. Never expose provider errors, credentials or cursor values. */
export async function pollGraphInbox(
  env: GraphEnvironment,
  now = Date.now(),
  request: typeof fetch = untracedFetch,
) {
  if (env.GRAPH_INBOUND_ENABLED !== "true") return "disabled";
  try {
    const config = await configuration(env, now);
    if (!config) return "unavailable";
    const { tenant, channel, scopeHash, endpoint, cipher, scope } = config;
    const args = [tenant, channel, scopeHash];
    const db = env.DB;
    const active =
      "EXISTS (SELECT 1 FROM inbound_channel_v2 c WHERE c.tenant_id = ? AND c.channel_id = ? AND c.opt_in_state = 'enabled' AND c.provider_path = 'microsoft-365')";
    const where = "tenant_id = ? AND channel_id = ? AND scope_hash = ?";
    await db
      .prepare(`INSERT OR IGNORE INTO graph_inbound_cursor (tenant_id,channel_id,scope_hash)
      SELECT ?,?,? WHERE ${active}`)
      .bind(...args, tenant, channel)
      .run();
    const state = await db
      .prepare(`UPDATE graph_inbound_cursor SET revision=revision+1,retry_at=?
      WHERE ${where} AND reset_required=0 AND retry_at <= ? AND ${active} RETURNING revision, checkpoint`)
      .bind(now + 300_000, ...args, now, tenant, channel)
      .first<{ revision: number; checkpoint: string | null }>();
    if (!state) return "skipped";

    let url = initialUrl(endpoint, now);
    if (state.checkpoint) {
      const data = Uint8Array.from(atob(state.checkpoint), (c) => c.charCodeAt(0));
      url = new TextDecoder().decode(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: data.slice(0, 12), additionalData: scope },
          cipher,
          data.slice(12),
        ),
      );
    }
    const get = async (target: string) => {
      const response = await request(target, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: "Bearer " + config.token,
          Prefer: 'odata.maxpagesize=10, IdType="ImmutableId"',
        },
      });
      if (response.status !== 200) {
        const retry = retryAt(response.headers.get("Retry-After"), Math.max(now, Date.now()));
        await db
          .prepare(`UPDATE graph_inbound_cursor SET retry_at=max(retry_at,?) WHERE ${where}`)
          .bind(retry, ...args)
          .run();

        if (response.status === 429) throw new GraphThrottled();
      }
      return response;
    };
    const response = await get(url);
    if (response.status !== 200) {
      if (state.checkpoint && (await invalidCheckpoint(response))) {
        const paused = await db
          .prepare(`UPDATE graph_inbound_cursor SET reset_required=1 WHERE ${where} AND revision=?`)
          .bind(...args, state.revision)
          .run();
        return paused.meta.changes === 1 ? "reset-required" : "skipped";
      }
      return "unavailable";
    }
    const page = await readGraphPage(response, endpoint, now, async () => {
      const folder = await get(endpoint.replace("/messages/delta", "?$select=id"));
      if (folder.status !== 200) throw new Error("Inbox lookup unavailable");
      const result = JSON.parse(await readBoundedResponseText(folder, 8192, "Invalid Inbox"));
      return result.id;
    });
    const statements: D1PreparedStatement[] = [];
    for (const observation of page.observations) {
      const message: InboundCopyMessage = {
        kind: "inbound-copy",
        tenantId: tenant,
        receivingChannelId: channel,
        receiptId: await config.receipt(observation.id),
        receivedAt: observation.receivedAt,
        correspondent: { senderDomain: observation.senderDomain },
        headers: observation.headers,
        classification: "dual-delivery",
        verdictProvenance: "unverified-channel",
      };
      await writeInboundEvidence(
        { prepare: (sql) => db.prepare(sql), batch: async (batch) => statements.push(...batch) },
        message,
        extractVerdicts(message),
      );
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: scope },
      cipher,
      encoder.encode(page.link),
    );
    const checkpoint = btoa(String.fromCharCode(...iv, ...new Uint8Array(encrypted)));
    // A stale claim trips the revision CHECK, rolling back all evidence writes.
    statements.push(
      db
        .prepare(`INSERT INTO graph_inbound_cursor (tenant_id,channel_id,scope_hash,checkpoint,revision)
      VALUES (?,?,?,?,CASE WHEN EXISTS (
        SELECT 1 FROM graph_inbound_cursor WHERE ${where} AND revision=? AND ${active}
      ) THEN ? ELSE -1 END)
      ON CONFLICT (tenant_id,channel_id,scope_hash) DO UPDATE SET checkpoint=excluded.checkpoint`)
        .bind(...args, checkpoint, ...args, state.revision, tenant, channel, state.revision),
    );
    await db.batch(statements);
    return page.unassessable > 0 ? "recorded-with-unassessable" : "recorded";
  } catch (error) {
    return error instanceof GraphThrottled ? "throttled" : "unavailable";
  }
}
