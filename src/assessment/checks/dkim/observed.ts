import { isDkimSelectorObservation, narrowAssessmentContext } from "../../context";
import { defineCheck } from "../../registry";
import { assessDkimSelectors, type DkimSelectorPosture } from "./assessment";
import type { DkimSelectorObservation } from "../../../storage/dkim-selectors";
import type { Finding } from "../../../shared/types";

const observedSelectorCheck = defineCheck({
  id: "dkim-observed-selector-records",
  category: "dkim",
  severity: "critical",
  title: "Report-observed DKIM selector records",
  rationale:
    "Selectors seen in aggregate reports are authoritative evidence of keys that active sending sources rely on.",
  remediation:
    "Publish and verify a replacement selector before signing with it, retain the previous key for an overlap window, and stop using a selector before removing or revoking it.",
  async run(context): Promise<Finding> {
    const input = readSelectorObservations(context);
    if (input.kind === "invalid") {
      return observedFinding(
        "error",
        "Invalid selector observation input",
        "Stored selector observations did not match the frozen observation shape.",
      );
    }
    let narrowed;
    try {
      narrowed = narrowAssessmentContext(context);
    } catch {
      return observedFinding(
        "skipped",
        null,
        "A valid assessment domain and resolver are required.",
      );
    }
    if (input.kind === "absent") {
      return observedFinding(
        "skipped",
        null,
        "Stored selector observations were not loaded for this assessment.",
      );
    }
    if (input.observations.length === 0) {
      return observedFinding(
        "skipped",
        "No selectors in stored reports",
        "No report-observed selector exists to inspect; this is not a passing key check.",
      );
    }
    const domain = normalizeDomain(narrowed.domain);
    if (input.observations.some((observation) => normalizeDomain(observation.domain) !== domain)) {
      return observedFinding(
        "error",
        "Selector observations outside the assessment domain",
        "The observation loader returned data outside the domain-scoped assessment.",
      );
    }

    const now = narrowed.now;
    const activeObservations =
      now === undefined
        ? input.observations
        : input.observations.filter(
            (observation) =>
              observation.lastSeen >=
              Math.floor(now / 1_000) - DEFAULT_ACTIVE_SELECTOR_WINDOW_SECONDS,
          );
    if (activeObservations.length === 0) {
      return observedFinding(
        "skipped",
        "No recently observed selectors",
        "No report-observed selector had recent traffic within the 30-day recency window; retired selectors are not scored as active failures.",
      );
    }

    let assessments;
    try {
      assessments = await assessDkimSelectors(activeObservations, narrowed.resolver);
    } catch {
      return observedFinding(
        "error",
        "Selector assessment failed",
        "The report-observed selector records could not be assessed.",
      );
    }
    const observed = assessments
      .map(({ selector, posture }) => `${selector}: ${posture}`)
      .join(", ");
    const critical = assessments.filter(({ posture }) => CRITICAL_POSTURES.includes(posture));
    if (critical.length > 0) {
      const detail = critical
        .map(
          ({ selector, sourceIps, detail: issue }) =>
            `${selector} from ${sourceIps.join(", ")}: ${issue}`,
        )
        .join(" ");
      return observedFinding(
        "fail",
        observed,
        `A broken rotation or unusable key affects active report-observed selectors. ${detail}`,
      );
    }
    const errors = assessments.filter(({ posture }) => posture === "error");
    if (errors.length > 0) {
      return observedFinding(
        "error",
        observed,
        "One or more report-observed selector lookups were inconclusive; they are not treated as missing or passing.",
      );
    }
    const warnings = assessments.filter(
      ({ posture, stale }) => stale || WARNING_POSTURES.includes(posture),
    );
    if (warnings.length > 0) {
      return observedFinding("warn", observed, warnings.map(({ detail }) => detail).join(" "));
    }
    return observedFinding(
      "pass",
      observed,
      "Every report-observed selector publishes a usable DKIM key.",
    );
  },
});

type ObservationInput =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | {
      readonly kind: "present";
      readonly observations: readonly DkimSelectorObservation[];
    };

function readSelectorObservations(value: unknown): ObservationInput {
  if (!isRecord(value) || !("dkimSelectorObservations" in value)) {
    return { kind: "absent" };
  }
  const observations = value.dkimSelectorObservations;
  if (!Array.isArray(observations) || !observations.every(isDkimSelectorObservation)) {
    return { kind: "invalid" };
  }
  return {
    kind: "present",
    observations: Object.freeze(
      observations.map((observation) => Object.freeze({ ...observation })),
    ),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const DEFAULT_ACTIVE_SELECTOR_WINDOW_SECONDS = 30 * 24 * 60 * 60;
const CRITICAL_POSTURES: readonly DkimSelectorPosture[] = [
  "missing",
  "revoked",
  "critical",
  "invalid",
];
const WARNING_POSTURES: readonly DkimSelectorPosture[] = ["weak", "testing"];

function normalizeDomain(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/u, "");
}

function observedFinding(
  status: Finding["status"],
  observed: string | null,
  detail: string,
): Finding {
  return {
    checkId: "dkim-observed-selector-records",
    status,
    observed,
    expected: "Every report-observed selector publishes a valid, non-revoked DKIM key",
    detail,
  };
}

export default observedSelectorCheck;
