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

export function SourceClassificationGuidance() {
  return (
    <section
      aria-label="Optional source classification"
      data-source-workflow="classification-optional"
    >
      <header className="grid gap-1">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Optional classification
        </p>
        <h2 className="text-md font-semibold text-ink" id="source-classification-guidance-heading">
          Classify a source when the decision helps
        </h2>
        <p className="text-sm text-ink-soft">
          The sender inventory is the complete starting point. Every observed source remains in the
          inventory whether or not you classify it; classification is available after you inspect
          the evidence and want the product to interpret that source differently.
        </p>
      </header>
      <details
        className="mt-4 border-y border-border bg-surface px-6 py-4 text-sm text-ink-soft"
        id="source-classification-guidance"
      >
        <summary className="cursor-pointer font-medium text-ink focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
          What a source classification changes
        </summary>
        <p className="mt-3">
          A classification records your decision about how to interpret a source&apos;s evidence. It
          appears with that source&apos;s retained authentication evidence and audit history; it
          does not delete observations or make an unclassified source disappear.
        </p>
        <ul className="mt-3 grid gap-2 pl-5">
          <li>
            <strong>Authorise</strong> records the source as an expected sender. New-sender alerts
            stop treating it as unresolved, and passing authentication evidence can count towards
            rollout readiness.
          </li>
          <li>
            <strong>Mark forwarder</strong> records that the source relays mail for another sender.
            It stays distinct from an authorised sender, but no longer counts as unidentified in
            rollout readiness.
          </li>
          <li>
            <strong>Reject</strong> records that the source is not authorised for this domain. It
            remains visible, remains eligible for new-sender alerts, and does not clear an
            unidentified-source rollout blocker.
          </li>
          <li>
            <strong>Investigate</strong> records that more evidence is needed. The source remains
            unresolved for alerting and rollout readiness until you make another decision.
          </li>
        </ul>
        <p className="mt-3">
          These choices change how the source is presented, alerted on, and included in rollout
          evidence. They do not change the domain posture score or rewrite the reports already
          received.
        </p>
        <p className="mt-3">
          <strong>Unclassified is a supported state.</strong> Leave a source unclassified when its
          evidence is incomplete or its role is not yet known. It remains visible, is not treated as
          authorised, and can be revisited without losing its audit history.
        </p>
      </details>
    </section>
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

/**
 * Address-level escape-hatch reads retained for unresolved ranges and drilldown tooling.
 * @public
 */
export async function fetchAddressInventory(request = defaultFetch) {
  return sourceDecisionRequest("/api/v1/sources", { method: "GET" }, request, null);
}

/** @public */
export async function fetchAddressOnboardingQueue(request = defaultFetch) {
  return sourceDecisionRequest(
    "/api/v1/sources/onboarding",
    { method: "GET" },
    request,
    "onboarding",
  );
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
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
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
