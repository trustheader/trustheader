import { useCallback, useEffect, useState } from "react";

import Overview from "../features/overview/overview.jsx";
import { defaultFetch } from "../shared/fetcher.ts";
import { Button, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";
import { readJsonResponse } from "./surface-shared.jsx";

export function OverviewGuidance() {
  return (
    <details className="border-b border-border bg-surface px-6 py-3 text-sm text-ink-soft">
      <summary
        aria-controls="overview-guidance-content"
        className="w-fit cursor-pointer font-semibold text-primary underline decoration-dotted underline-offset-[0.2em] hover:decoration-solid focus-visible:outline-3 focus-visible:outline-ring focus-visible:outline-offset-3"
      >
        How to read this overview
      </summary>
      <div
        id="overview-guidance-content"
        className="mt-2 grid gap-3 border-l-3 border-strong bg-canvas px-4 py-3 [&>p]:max-w-prose [&>:first-child]:mt-0 [&>:last-child]:mb-0"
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

export async function loadOverview(request = defaultFetch, signal = undefined) {
  const response = await request("/api/v1/overview", {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await readJsonResponse(response);
  if (!isOverview(body.data?.overview)) {
    throw new Error("The request failed with 200.");
  }
  const { overview, viewer } = body.data;
  return {
    ...overview,
    recentActivity: collapseConsecutiveAssessmentActivity(overview.recentActivity),
    ...(isViewer(viewer) ? { viewer } : {}),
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

export default function OverviewPage({ onViewer } = {}) {
  const [state, setState] = useState({ status: "loading" });
  const refresh = useCallback(
    async (signal = undefined) => {
      setState({ status: "loading" });
      try {
        const overview = await loadOverview(defaultFetch, signal);
        if (signal?.aborted) return;
        onViewer?.(overview.viewer ?? null);
        setState({ status: "ready", overview });
      } catch (error) {
        if (signal?.aborted || error?.name === "AbortError") return;
        onViewer?.(null);
        setState({
          status: "error",
          message: error instanceof Error ? error.message : "Overview could not load.",
        });
      }
    },
    [onViewer],
  );
  useEffect(() => {
    const controller = new globalThis.AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);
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

function isViewer(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.identity === "string" &&
    value.identity.trim() !== "" &&
    ["admin", "operator", "viewer"].includes(value.role)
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
    value.recentActivity.every(isActivityItem) &&
    (value.activityFeed === undefined ||
      (Array.isArray(value.activityFeed) && value.activityFeed.every(isActivityItem))) &&
    (value.alignmentTrend === undefined || isAlignmentTrend(value.alignmentTrend))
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
const activityKinds = new Set(["alert", "assessment", "report"]);
const recordKinds = new Set(["dmarc-policy", "external-authorization"]);
const recordStatuses = new Set(["published", "missing", "mismatch", "unverifiable", "not-checked"]);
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
    (value.recordsToReview === undefined ||
      (Array.isArray(value.recordsToReview) &&
        value.recordsToReview.every(
          (record) =>
            record !== null &&
            typeof record === "object" &&
            recordKinds.has(record.kind) &&
            recordStatuses.has(record.status) &&
            typeof record.name === "string" &&
            record.name.trim() !== "",
        ))) &&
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

function isAlignmentTrend(days) {
  return (
    Array.isArray(days) &&
    (days.length === 0 || days.length === 30) &&
    days.every((point, index) => {
      if (point === null || typeof point !== "object") return false;
      if (typeof point.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(point.day)) return false;
      const stamp = Date.parse(point.day);
      return (
        Number.isFinite(stamp) &&
        new Date(stamp).toISOString().slice(0, 10) === point.day &&
        (index === 0 || stamp - Date.parse(days[index - 1].day) === 86_400_000) &&
        Number.isSafeInteger(point.evaluatedMessages) &&
        point.evaluatedMessages >= 0 &&
        (point.evaluatedMessages === 0
          ? point.alignedPassRate === null
          : typeof point.alignedPassRate === "number" &&
            point.alignedPassRate >= 0 &&
            point.alignedPassRate <= 100)
      );
    })
  );
}

function validTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
