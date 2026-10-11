import { useCallback, useEffect, useState } from "react";

import Overview from "../features/overview/overview.jsx";
import { defaultFetch } from "../shared/fetcher.ts";
import { Button, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

export function OverviewGuidance() {
  return (
    <details className="max-w-[42rem] border-b border-border bg-surface px-6 py-3 text-sm text-ink-soft">
      <summary
        aria-controls="overview-guidance-content"
        className="w-fit cursor-pointer font-semibold text-primary underline decoration-dotted underline-offset-[0.2em] hover:decoration-solid focus-visible:outline-3 focus-visible:outline-ring focus-visible:outline-offset-3"
      >
        How to read this overview
      </summary>
      <div
        id="overview-guidance-content"
        className="mt-2 grid gap-3 border-l-3 border-border-strong bg-canvas px-4 py-3 [&>:first-child]:mt-0 [&>:last-child]:mb-0"
        aria-live="polite"
      >
        <p>
          The aligned pass rate counts messages where the domain visible to the recipient matches a
          sender identity authenticated by SPF or DKIM. A higher rate means more observed mail could
          be verified as belonging to the domain.
        </p>
        <p>
          “Needs attention” identifies a domain with a finding to review. A domain that could not be
          checked is not treated as passing or failing, and should be checked again before changing
          mail settings. The panel qualifies current DNS publication and verification state; a
          stored assessment grade does not independently qualify because it can include historical
          report evidence, skipped checks, and transient inputs. Stored grades remain visible in
          assessment history and recent activity.
        </p>
      </div>
    </details>
  );
}

export async function loadOverview(request = defaultFetch) {
  const response = await request("/api/v1/overview", {
    headers: { accept: "application/json" },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok" || !isOverview(body.data?.overview)) {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  return {
    ...body.data.overview,
    recentActivity: collapseConsecutiveAssessmentActivity(body.data.overview.recentActivity),
  };
}

export function collapseConsecutiveAssessmentActivity(items) {
  const collapsed = [];
  for (const item of items) {
    const previous = collapsed.at(-1);
    if (
      item.kind === "assessment" &&
      previous?.item.kind === "assessment" &&
      item.title === previous.item.title &&
      item.detail === previous.item.detail &&
      item.tone === previous.item.tone
    ) {
      previous.count += 1;
      continue;
    }
    collapsed.push({ item, count: 1 });
  }
  return collapsed.map(({ item, count }) =>
    count === 1 ? item : { ...item, detail: `${item.detail} · repeated ${count} times` },
  );
}

export default function OverviewPage() {
  const [state, setState] = useState({ status: "loading" });
  const refresh = useCallback(async () => {
    setState({ status: "loading" });
    try {
      setState({ status: "ready", overview: await loadOverview() });
    } catch (error) {
      setState({
        status: "error",
        message: error instanceof Error ? error.message : "Overview could not load.",
      });
    }
  }, []);
  useEffect(() => void refresh(), [refresh]);
  if (state.status === "loading") {
    return (
      <div data-screen="overview">
        <RouteLoadingState label="Loading overview" />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div data-screen="overview">
        <ErrorState
          title="Overview could not load"
          action={<Button onClick={() => void refresh()}>Try again</Button>}
        >
          {state.message}
        </ErrorState>
      </div>
    );
  }
  return (
    <div data-screen="overview">
      <OverviewGuidance />
      <Overview overview={state.overview} />
    </div>
  );
}

function isOverview(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    (value.undeliverableAlertRules === undefined ||
      (Number.isSafeInteger(value.undeliverableAlertRules) &&
        value.undeliverableAlertRules >= 0)) &&
    Number.isSafeInteger(value.monitoredDomains) &&
    value.monitoredDomains >= 0 &&
    Number.isSafeInteger(value.messageVolume) &&
    value.messageVolume >= 0 &&
    (value.alignedPassRate === null ||
      (typeof value.alignedPassRate === "number" &&
        value.alignedPassRate >= 0 &&
        value.alignedPassRate <= 100)) &&
    Number.isSafeInteger(value.sendingSources) &&
    value.sendingSources >= 0 &&
    isAuthenticityOrigins(value.authenticityOrigins) &&
    Array.isArray(value.attention) &&
    value.attention.every(isAttentionItem) &&
    Array.isArray(value.recentActivity) &&
    value.recentActivity.every(isActivityItem)
  );
}

function isAuthenticityOrigins(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    isTrafficPopulation(value.authenticallyIncluded) &&
    isTrafficPopulation(value.operatorIncluded) &&
    isTrafficPopulation(value.unassessed)
  );
}

function isTrafficPopulation(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    Number.isSafeInteger(value.messageVolume) &&
    value.messageVolume >= 0 &&
    (value.alignedPassRate === null ||
      (typeof value.alignedPassRate === "number" &&
        value.alignedPassRate >= 0 &&
        value.alignedPassRate <= 100)) &&
    Number.isSafeInteger(value.sendingSources) &&
    value.sendingSources >= 0
  );
}

const attentionStates = new Set(["action-needed", "could-not-check", "stale", "unchecked"]);
const domainStatuses = new Set(["verified", "incomplete", "unverifiable", "unchecked"]);
const activityKinds = new Set(["alert", "assessment"]);
const activityTones = new Set(["critical", "warn", "info", "neutral"]);

function isAttentionItem(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.policyDomain === "string" &&
    value.policyDomain.trim() !== "" &&
    attentionStates.has(value.state) &&
    domainStatuses.has(value.status) &&
    typeof value.stale === "boolean" &&
    (value.observedAt === null || validTimestamp(value.observedAt)) &&
    Number.isSafeInteger(value.actionNeededCount) &&
    value.actionNeededCount >= 0 &&
    Number.isSafeInteger(value.uncheckedCount) &&
    value.uncheckedCount >= 0 &&
    typeof value.href === "string" &&
    value.href.length > 0
  );
}

function isActivityItem(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    activityKinds.has(value.kind) &&
    typeof value.title === "string" &&
    typeof value.detail === "string" &&
    validTimestamp(value.occurredAt) &&
    typeof value.href === "string" &&
    value.href.length > 0 &&
    activityTones.has(value.tone)
  );
}

function validTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
