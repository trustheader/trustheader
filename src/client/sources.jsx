import { defaultFetch } from "../shared/fetcher.ts";

export function SourceInventoryRegion({ children }) {
  return (
    <div
      role="region"
      aria-label="Sender inventory"
      className="min-w-0"
      data-source-workflow="inventory-first"
    >
      {children}
    </div>
  );
}

export async function updateSourceDecision(sourceIp, patch, request = defaultFetch) {
  return sourceDecisionRequest(
    `/api/v1/sources/${encodeURIComponent(sourceIp)}`,
    { method: "PATCH", body: JSON.stringify(patch) },
    request,
    "source",
  );
}

export async function updateSourceEntityDecision(entityKey, decision, request = defaultFetch) {
  return sourceDecisionRequest(
    `/api/v1/source-entities/${encodeURIComponent(entityKey)}`,
    { method: "PATCH", body: JSON.stringify({ decision }) },
    request,
    null,
  );
}

export async function fetchSourceEntities(request = defaultFetch) {
  return sourceDecisionRequest("/api/v1/source-entities", { method: "GET" }, request, null);
}

export async function fetchSenderOnboarding(request = defaultFetch) {
  return sourceDecisionRequest(
    "/api/v1/sources/onboarding",
    { method: "GET" },
    request,
    "onboarding",
  );
}

export async function updateSourceEntityDecisions(entityKeys, decision, request = defaultFetch) {
  return sourceDecisionRequest(
    "/api/v1/source-entities/decisions",
    { method: "POST", body: JSON.stringify({ entityKeys, decision }) },
    request,
    null,
  );
}

const MAX_BULK_ITEMS = 100;

/**
 * Stores one decision for the selected named sources, then for the selected addresses.
 * Every selected item ends in exactly one list. `unconfirmed` holds the items whose result the
 * server did not report, so they may or may not have been stored.
 */
export async function decideInBulk({ sources, addresses }, decision, request = defaultFetch) {
  const outcome = { applied: [], rejected: [], unconfirmed: [] };
  const batches = [
    ...inBatches(sources).map((ids) => ({
      ids,
      kind: "source",
      idOf: (item) => item.entityKey,
      send: () => updateSourceEntityDecisions(ids, decision, request),
    })),
    ...inBatches(addresses).map((ids) => ({
      ids,
      kind: "address",
      idOf: (item) => item.sourceIp,
      send: () => updateSourceDecisions(ids, { decision }, request),
    })),
  ];
  for (const { ids, kind, idOf, send } of batches) {
    let applied = new Set();
    let rejected = new Map();
    let missing = { list: outcome.unconfirmed, reason: "The server did not report a result" };
    try {
      const result = await send();
      applied = new Set(result.applied.map(idOf));
      rejected = new Map(result.rejected.map((item) => [idOf(item), item.reason]));
    } catch (error) {
      missing = {
        list: error?.refused === true ? outcome.rejected : outcome.unconfirmed,
        reason: error instanceof Error ? error.message : "The request failed",
      };
    }
    for (const id of ids) {
      if (applied.has(id)) outcome.applied.push({ kind, id });
      else if (rejected.has(id)) outcome.rejected.push({ kind, id, reason: rejected.get(id) });
      else missing.list.push({ kind, id, reason: missing.reason });
    }
  }
  return outcome;
}

function inBatches(ids) {
  const batches = [];
  for (let start = 0; start < ids.length; start += MAX_BULK_ITEMS) {
    batches.push(ids.slice(start, start + MAX_BULK_ITEMS));
  }
  return batches;
}

export async function updateSourceDecisions(sourceIps, patch, request = defaultFetch) {
  return sourceDecisionRequest(
    "/api/v1/sources/decisions",
    {
      method: "POST",
      body: JSON.stringify({ sourceIps, ...patch }),
    },
    request,
    null,
  );
}

export async function updateSenderOnboarding(sourceIp, resolution, request = defaultFetch) {
  return sourceDecisionRequest(
    `/api/v1/sources/${encodeURIComponent(sourceIp)}/onboarding`,
    { method: "PATCH", body: JSON.stringify(resolution) },
    request,
    "source",
  );
}

export async function fetchSourceDecisionHistory(sourceIp, limit = 100, request = defaultFetch) {
  const parameters = new globalThis.URLSearchParams({ limit: String(limit) });
  return sourceDecisionRequest(
    `/api/v1/sources/${encodeURIComponent(sourceIp)}/history?${parameters}`,
    { method: "GET" },
    request,
    "history",
  );
}

async function sourceDecisionRequest(path, init, request, key) {
  const response = await request(path, {
    ...init,
    headers: {
      accept: "application/json",
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    // The API refuses a request before it writes, so nothing from a 4xx was stored.
    throw Object.assign(
      new Error(body?.error?.message ?? `The request failed with ${response.status}.`),
      { refused: response.status >= 400 && response.status < 500 },
    );
  }
  if (body.data === null || typeof body.data !== "object") {
    throw new Error("The source decision response was invalid.");
  }
  if (key === null) return body.data;
  if (!(key in body.data)) {
    throw new Error("The source decision response was invalid.");
  }
  return body.data[key];
}
