import type { SourceClassification, SourceDecision } from "./model";

export type SenderOnboardingState = "detected" | "needs-investigation" | "resolved";
export type SenderResolution = Exclude<SourceDecision, "uncategorized"> | "needs-investigation";

export interface SenderOnboardingEntry {
  readonly sourceIp: string;
  readonly state: SenderOnboardingState;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly messageCount: number;
  readonly authentication: { readonly dkim: string; readonly spf: string };
  readonly enrichment: {
    readonly platformKey: string | null;
    readonly platformName: string | null;
    readonly ptr?: string | null;
    readonly fcrdnsOk?: boolean | null;
    readonly asn?: number | null;
    readonly networkOperator?: string | null;
  };
  readonly resolution?: SenderResolution;
  readonly classification?: SourceClassification;
  readonly dnsChange?: SenderDnsChange;
}

export type SenderAuthenticationStatus = "pass" | "fail" | "unknown";

export interface SenderOnboardingDomainEvidence {
  readonly domain: string;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly messageCount: number;
  readonly periodsObserved: number;
  readonly authentication: SenderAuthenticationStatus;
}

/** The persisted queue projection returned by the repository boundary. */
export interface DurableSenderOnboardingEntry extends SenderOnboardingEntry {
  readonly queueAgeDays: number;
  readonly stateChangedAt: string;
  /** The decision in force. It can come from the named source, also while the address waits. */
  readonly decision: SourceDecision;
  readonly policyDomains: readonly SenderOnboardingDomainEvidence[];
  readonly classification: SourceClassification;
}

export interface SenderDnsChange {
  readonly recordType: "TXT";
  readonly recordName: "@";
  readonly instruction: string;
}

export type SenderOnboardingResolution =
  | { readonly kind: "authorized"; readonly spfInclude: string | null }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "forwarder" }
  | { readonly kind: "needs-investigation" };

/** A pure projection; persistence and queue delivery belong to the API layer. */
export function resolveSenderOnboarding(
  entry: SenderOnboardingEntry,
  resolution: SenderOnboardingResolution,
): SenderOnboardingEntry {
  if (resolution.kind === "needs-investigation") {
    return Object.freeze({
      ...entry,
      state: "needs-investigation",
      resolution: "needs-investigation",
    });
  }
  if (resolution.kind === "authorized") {
    return Object.freeze({
      ...entry,
      state: "resolved",
      resolution: "authorized",
      classification: "authorised-sender",
      ...(resolution.spfInclude === null
        ? {}
        : {
            dnsChange: Object.freeze({
              recordType: "TXT" as const,
              recordName: "@" as const,
              instruction: `Add include:${resolution.spfInclude} to the existing SPF record; do not replace other authorised mechanisms.`,
            }),
          }),
    });
  }
  if (resolution.kind === "forwarder") {
    return Object.freeze({
      ...entry,
      state: "resolved",
      resolution: "forwarder",
      classification: "forwarder",
    });
  }
  return Object.freeze({
    ...entry,
    state: "resolved",
    resolution: "unauthorized",
    classification: "unknown",
  });
}

export interface SenderInventorySource {
  readonly sourceIp: string;
  readonly classification: SourceClassification;
  readonly authentication: "pass" | "fail" | "unknown";
  readonly messageCount: number;
  readonly periodsObserved: number;
}

export interface SenderInventoryInput {
  readonly domain: string;
  readonly observedSince: string;
  readonly observedUntil: string;
  readonly sources: readonly SenderInventorySource[];
}

export interface SenderInventory {
  readonly domain: string;
  readonly observationDays: number;
  readonly knownGood: readonly SenderInventorySource[];
  readonly unidentified: readonly SenderInventorySource[];
  readonly unauthenticated: readonly SenderInventorySource[];
  readonly lowFrequencyRisk: readonly SenderInventorySource[];
  readonly readiness: {
    readonly suitableForEnforcement: boolean;
    readonly basis: string;
  };
}

const MINIMUM_ENFORCEMENT_OBSERVATION_DAYS = 30;

/**
 * Completeness is a time-bounded evidence statement, never a pass-rate claim:
 * rare senders can remain absent even across a long observation window.
 */
export function buildSenderInventory(input: SenderInventoryInput): SenderInventory {
  const observationDays = wholeDays(input.observedSince, input.observedUntil);
  const knownGood = input.sources.filter(
    (source) => source.classification === "authorised-sender" && source.authentication === "pass",
  );
  const unidentified = input.sources.filter((source) => source.classification === "unknown");
  const unauthenticated = input.sources.filter((source) => source.authentication !== "pass");
  const lowFrequencyRisk = input.sources.filter(
    (source) => source.periodsObserved <= 1 || source.messageCount <= 1,
  );
  const hasObservedSources = input.sources.length > 0;
  const hasAdequateObservation = observationDays >= MINIMUM_ENFORCEMENT_OBSERVATION_DAYS;
  const suitableForEnforcement =
    hasObservedSources &&
    hasAdequateObservation &&
    unidentified.length === 0 &&
    unauthenticated.length === 0 &&
    lowFrequencyRisk.length === 0;
  return Object.freeze({
    domain: input.domain,
    observationDays,
    knownGood: Object.freeze(knownGood),
    unidentified: Object.freeze(unidentified),
    unauthenticated: Object.freeze(unauthenticated),
    lowFrequencyRisk: Object.freeze(lowFrequencyRisk),
    readiness: Object.freeze({
      suitableForEnforcement,
      basis: readinessBasis(
        observationDays,
        hasObservedSources,
        hasAdequateObservation,
        unidentified.length,
        unauthenticated.length,
        lowFrequencyRisk.length,
      ),
    }),
  });
}

function readinessBasis(
  observationDays: number,
  hasObservedSources: boolean,
  hasAdequateObservation: boolean,
  unidentifiedCount: number,
  unauthenticatedCount: number,
  lowFrequencyCount: number,
): string {
  if (!hasObservedSources) {
    return `Observed for ${String(observationDays)} days, but no sending sources were observed; enforcement readiness cannot be established from an empty inventory.`;
  }
  if (!hasAdequateObservation) {
    return `Observed for ${String(observationDays)} days; the ${String(MINIMUM_ENFORCEMENT_OBSERVATION_DAYS)}-day minimum observation window has not been met.`;
  }
  const blockingCohorts = [
    cohort(unidentifiedCount, "unidentified"),
    cohort(unauthenticatedCount, "unauthenticated"),
    cohort(lowFrequencyCount, "low-frequency"),
  ].filter((value): value is string => value !== null);
  if (blockingCohorts.length > 0) {
    return `Observed for ${String(observationDays)} days; blocking cohorts: ${blockingCohorts.join(", ")}.`;
  }
  return `Observed for ${String(observationDays)} days; this is not a census, and low-frequency senders can be absent from the window.`;
}

function cohort(count: number, name: string): string | null {
  if (count === 0) return null;
  return `${String(count)} ${name} ${count === 1 ? "source" : "sources"}`;
}

function wholeDays(start: string, end: string): number {
  const startTime = Date.parse(start);
  const endTime = Date.parse(end);
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime < startTime) {
    throw new Error("Inventory observation window is invalid.");
  }
  return Math.floor((endTime - startTime) / 86_400_000);
}
