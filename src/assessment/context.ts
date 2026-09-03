import { parseIpv6 } from "../shared/ip";
import type { Resolver } from "../shared/resolver";
import type { AssessmentContext } from "../shared/types";
import type { DkimSelectorObservation } from "../storage/dkim-selectors";
import type { PublicSuffixIndex } from "./checks/dmarc/public-suffix";
import type { SmtpProbeAuthorizer, SmtpProberClient } from "./prober";

/**
 * Internal runtime inputs for check implementations. The public Check seam
 * deliberately remains AssessmentContext = unknown; every check narrows it
 * through this module before use.
 */
export interface AssessmentExecutionContext {
  readonly domain: string;
  readonly tenantId?: string;
  readonly resolver: Resolver;
  readonly smtpProber?: SmtpProberClient;
  readonly smtpProbeAuthorizer?: SmtpProbeAuthorizer;
  readonly abortSignal?: AbortSignal;
  readonly fetcher?: typeof fetch;
  readonly now?: number;
  readonly reportVolume?: number;
  readonly intentionallyNonSending?: boolean;
  readonly dnssecExpiryWarningMs?: number;
  readonly certificateExpiryWarningMs?: number;
  readonly knownDkimSelectors?: readonly string[];
  readonly dkimSelectorObservations?: readonly DkimSelectorObservation[];
  readonly observedSourceIps?: readonly string[];
  /** False when the stored set exceeded the bounded scheduled-query window. */
  readonly observedSourceIpsComplete?: boolean;
  /** Deployment-owned opt-in blocklist configuration. */
  readonly blocklistEnabled?: boolean;
  readonly blocklistKey?: string;
  readonly reportingDomain?: string;
  readonly publicSuffixIndex?: PublicSuffixIndex;
}

export class AssessmentContextError extends Error {
  constructor() {
    super("Assessment context is missing or invalid");
    this.name = "AssessmentContextError";
  }
}

export function narrowAssessmentContext(value: AssessmentContext): AssessmentExecutionContext {
  if (!isRecord(value)) {
    throw new AssessmentContextError();
  }

  const {
    domain,
    tenantId,
    resolver,
    smtpProber,
    smtpProbeAuthorizer,
    abortSignal,
    fetcher,
    now,
    reportVolume,
    intentionallyNonSending,
    dnssecExpiryWarningMs,
    certificateExpiryWarningMs,
    knownDkimSelectors,
    dkimSelectorObservations,
    observedSourceIps,
    observedSourceIpsComplete,
    blocklistEnabled,
    blocklistKey,
    reportingDomain,
    publicSuffixIndex,
  } = value;

  if (
    !isDomain(domain) ||
    (tenantId !== undefined && !isNonEmptyString(tenantId)) ||
    !isResolver(resolver) ||
    (smtpProber !== undefined && !isSmtpProber(smtpProber)) ||
    (smtpProbeAuthorizer !== undefined && !isSmtpProbeAuthorizer(smtpProbeAuthorizer)) ||
    (abortSignal !== undefined && !isAbortSignal(abortSignal)) ||
    (fetcher !== undefined && !isFetcher(fetcher)) ||
    (now !== undefined && !isNonNegativeFiniteNumber(now)) ||
    (reportVolume !== undefined && !isNonNegativeSafeInteger(reportVolume)) ||
    (intentionallyNonSending !== undefined && typeof intentionallyNonSending !== "boolean") ||
    (dnssecExpiryWarningMs !== undefined && !isNonNegativeFiniteNumber(dnssecExpiryWarningMs)) ||
    (certificateExpiryWarningMs !== undefined &&
      !isNonNegativeFiniteNumber(certificateExpiryWarningMs)) ||
    (knownDkimSelectors !== undefined &&
      (!Array.isArray(knownDkimSelectors) || !knownDkimSelectors.every(isNonEmptyString))) ||
    (dkimSelectorObservations !== undefined &&
      (!Array.isArray(dkimSelectorObservations) ||
        !dkimSelectorObservations.every(isDkimSelectorObservation))) ||
    (observedSourceIps !== undefined &&
      (!Array.isArray(observedSourceIps) || !observedSourceIps.every(isIpAddress))) ||
    (observedSourceIpsComplete !== undefined && typeof observedSourceIpsComplete !== "boolean") ||
    (blocklistEnabled !== undefined && typeof blocklistEnabled !== "boolean") ||
    (blocklistKey !== undefined && typeof blocklistKey !== "string") ||
    (reportingDomain !== undefined && !isDomain(reportingDomain)) ||
    (publicSuffixIndex !== undefined && !isPublicSuffixIndex(publicSuffixIndex))
  ) {
    throw new AssessmentContextError();
  }

  const effectiveKnownDkimSelectors =
    dkimSelectorObservations === undefined
      ? knownDkimSelectors
      : [
          ...new Set([
            ...(knownDkimSelectors ?? []),
            ...dkimSelectorObservations.map(({ selector }) => selector),
          ]),
        ];

  return Object.freeze({
    domain,
    ...(tenantId === undefined ? {} : { tenantId }),
    resolver,
    ...(smtpProber === undefined ? {} : { smtpProber }),
    ...(smtpProbeAuthorizer === undefined ? {} : { smtpProbeAuthorizer }),
    ...(abortSignal === undefined ? {} : { abortSignal }),
    ...(fetcher === undefined ? {} : { fetcher }),
    ...(now === undefined ? {} : { now }),
    ...(reportVolume === undefined ? {} : { reportVolume }),
    ...(intentionallyNonSending === undefined ? {} : { intentionallyNonSending }),
    ...(dnssecExpiryWarningMs === undefined ? {} : { dnssecExpiryWarningMs }),
    ...(certificateExpiryWarningMs === undefined ? {} : { certificateExpiryWarningMs }),
    ...(effectiveKnownDkimSelectors === undefined
      ? {}
      : {
          knownDkimSelectors: Object.freeze([...effectiveKnownDkimSelectors]),
        }),
    ...(dkimSelectorObservations === undefined
      ? {}
      : {
          dkimSelectorObservations: Object.freeze(
            dkimSelectorObservations.map((observation) => Object.freeze({ ...observation })),
          ),
        }),
    ...(observedSourceIps === undefined
      ? {}
      : { observedSourceIps: Object.freeze([...observedSourceIps]) }),
    ...(observedSourceIpsComplete === undefined ? {} : { observedSourceIpsComplete }),
    ...(blocklistEnabled === undefined ? {} : { blocklistEnabled }),
    ...(blocklistKey === undefined ? {} : { blocklistKey }),
    ...(reportingDomain === undefined ? {} : { reportingDomain }),
    ...(publicSuffixIndex === undefined ? {} : { publicSuffixIndex }),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isResolver(value: unknown): value is Resolver {
  return isRecord(value) && typeof value.query === "function";
}

function isFetcher(value: unknown): value is typeof fetch {
  return typeof value === "function";
}

function isSmtpProber(value: unknown): value is SmtpProberClient {
  return isRecord(value) && typeof value.probe === "function";
}

function isSmtpProbeAuthorizer(value: unknown): value is SmtpProbeAuthorizer {
  return isRecord(value) && typeof value.authorize === "function";
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    isRecord(value) &&
    typeof value.aborted === "boolean" &&
    typeof value.addEventListener === "function" &&
    typeof value.removeEventListener === "function"
  );
}

function isDomain(value: unknown): value is string {
  return (
    isNonEmptyString(value) && value.length <= 253 && !/\s/.test(value) && !value.includes("..")
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isIpAddress(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (parseIpv6(value) !== null) return true;
  const parts = value.split(".");
  return (
    parts.length === 4 &&
    parts.every((part) => /^(?:0|[1-9]\d{0,2})$/u.test(part) && Number(part) <= 255)
  );
}

export function isDkimSelectorObservation(value: unknown): value is DkimSelectorObservation {
  return (
    isRecord(value) &&
    isDomain(value.domain) &&
    isNonEmptyString(value.selector) &&
    isIpAddress(value.sourceIp) &&
    Number.isSafeInteger(value.firstSeen) &&
    Number(value.firstSeen) >= 0 &&
    Number.isSafeInteger(value.lastSeen) &&
    Number(value.lastSeen) >= Number(value.firstSeen)
  );
}

function isPublicSuffixIndex(value: unknown): value is PublicSuffixIndex {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.ruleCount) &&
    Number(value.ruleCount) > 0 &&
    typeof value.organisationalDomain === "function"
  );
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}
