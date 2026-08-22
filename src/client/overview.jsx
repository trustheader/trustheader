import { useCallback, useEffect, useState } from "react";

import Overview from "../features/overview/overview.jsx";
import { defaultFetch } from "../shared/fetcher.ts";
import { Button, ErrorState, Explanation, LoadingState } from "./design-system.jsx";

export function OverviewGuidance() {
  return (
    <Explanation id="overview-guidance" summary="How to read this overview">
      <p>
        The aligned pass rate counts messages where the domain visible to the recipient matches a
        sender identity authenticated by SPF or DKIM. A higher rate means more observed mail could
        be verified as belonging to the domain.
      </p>
      <p>
        “Needs attention” identifies a domain with a finding to review. A domain that could not be
        checked is not treated as passing or failing, and should be checked again before changing
        mail settings.
      </p>
    </Explanation>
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
  return body.data.overview;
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
        <LoadingState count={4} label="Loading overview" />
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
    Array.isArray(value.attention) &&
    value.attention.every(isAttentionItem) &&
    Array.isArray(value.recentActivity) &&
    value.recentActivity.every(isActivityItem)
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
