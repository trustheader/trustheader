import {
  assertContainerDepth,
  assertDecompressedSize,
  assertNoDoctypeOrEntity,
} from "../decode/hardening";
import { extractInboundHeaders, MAX_HEADER_BYTES } from "../inbound/headers";
import { isInboundCorrespondentDomain } from "../inbound/addressing";
import { readBoundedResponseText } from "../../shared/bounded-response";

const selection = "id,receivedDateTime,internetMessageHeaders";
const historyMs = 30 * 86400_000;
const encoder = new TextEncoder();

export function initialUrl(endpoint: string, now: number): string {
  const since = new Date(now - historyMs).toISOString();
  return endpoint + "?$select=" + selection + "&$filter=receivedDateTime%20ge%20" + since;
}

function requireValid(valid: unknown): asserts valid {
  if (!valid) throw new Error("invalid Graph page");
}

// Graph embeds the original selection in opaque state. Never reconstruct that token.
async function continuation(
  link: unknown,
  endpoint: string,
  token: string,
  resolveInbox?: () => Promise<string>,
): Promise<string> {
  requireValid(
    typeof link === "string" && link.length <= 8192 && !/[\s\\]/u.test(link) && !link.includes("#"),
  );
  const mailbox = endpoint.slice(0, endpoint.lastIndexOf("/mailFolders/"));
  requireValid(link.startsWith(mailbox + "/"));
  const path = link.slice(mailbox.length, link.indexOf("?"));
  const folder = /^\/mailfolders(?:\/([^/]+)|\('([^']+)'\))\/messages\/delta$/iu.exec(path);
  requireValid(folder);
  const key = decodeURIComponent(folder[1] ?? folder[2] ?? "");
  requireValid(/^[A-Za-z0-9_+=-]+$/u.test(key));
  const params = new URL(link).searchParams;
  requireValid(params.getAll(token).length === 1 && params.get(token));
  requireValid(params.getAll("$select").length <= 1);
  for (const [key, value] of params) {
    requireValid(key === token || (key === "$select" && value === selection));
  }
  if (key.toLowerCase() !== "inbox") {
    requireValid(resolveInbox && key === (await resolveInbox()));
  }
  return link;
}

function inspect(value: unknown, depth = 0): void {
  if (!value || typeof value !== "object") return;
  assertContainerDepth(depth, 8);
  for (const [key, nested] of Object.entries(value)) {
    requireValid(!/^(body|bodyPreview|uniqueBody|attachments)$/iu.test(key));
    inspect(nested, depth + 1);
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function project(headers: unknown) {
  requireValid(Array.isArray(headers) && headers.length > 0 && headers.length <= 1000);
  const lines: string[] = [];
  for (const field of headers) {
    requireValid(
      record(field) &&
        typeof field.name === "string" &&
        /^[!-9;-~]+$/u.test(field.name) &&
        typeof field.value === "string",
    );
    const value = field.value.replace(/\r\n[ \t]+/gu, " ");
    requireValid(!/[\r\n\0]/u.test(value));
    // Only the plain parser's reduced method/result tuples can reach storage.
    if (/^(from|authentication-results)$/iu.test(field.name)) lines.push(field.name + ": " + value);
  }
  const bytes = encoder.encode(lines.join("\r\n") + "\r\n\r\n");
  assertDecompressedSize(bytes.length, MAX_HEADER_BYTES);
  assertNoDoctypeOrEntity(bytes);
  const body = new Response(bytes).body;
  requireValid(body);
  const { outer } = await extractInboundHeaders(body);
  if (!outer.senderDomain || !isInboundCorrespondentDomain(outer.senderDomain)) return null;
  return { headers: outer, senderDomain: outer.senderDomain };
}

/** Validate the complete page before exposing any observations to the writer. */
export async function readGraphPage(
  response: Response,
  endpoint: string,
  now: number,
  resolveInbox?: () => Promise<string>,
) {
  const raw = await readBoundedResponseText(response, 1024 * 1024, "Graph page too large");
  requireValid(!raw.includes("\uFFFD"));
  const page: unknown = JSON.parse(raw);
  inspect(page);
  requireValid(record(page) && Array.isArray(page.value) && page.value.length <= 10);
  const next = "@odata.nextLink" in page;
  const settled = "@odata.deltaLink" in page;
  requireValid(next !== settled);
  const link = next
    ? await continuation(page["@odata.nextLink"], endpoint, "$skiptoken", resolveInbox)
    : await continuation(page["@odata.deltaLink"], endpoint, "$deltatoken", resolveInbox);
  const observations = [];
  let unassessable = 0;
  for (const item of page.value) {
    requireValid(
      record(item) && typeof item.id === "string" && item.id.length > 0 && item.id.length <= 1024,
    );
    // Evidence records receipt history. A subsequent move cannot undo an observation.
    if ("@removed" in item) continue;
    requireValid(
      typeof item.receivedDateTime === "string" &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u.test(item.receivedDateTime),
    );
    const received = Date.parse(item.receivedDateTime);
    requireValid(Number.isFinite(received) && received <= now);
    if (received < now - historyMs) continue;
    const projection = await project(item.internetMessageHeaders);
    if (projection === null) {
      unassessable += 1;
      continue;
    }
    observations.push({
      id: item.id,
      receivedAt: new Date(received).toISOString(),
      ...projection,
    });
  }
  return { link, observations, unassessable };
}
