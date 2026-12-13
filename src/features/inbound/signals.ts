import {
  generateLookalikePermutations,
  type LookalikeTechnique,
} from "../../assessment/checks/lookalike/permutations";
import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import type {
  AuthenticationObservation,
  ParsedAuthenticationEvidence,
} from "../../ingest/inbound/authentication-results";
import type { BoundedInboundHeaders } from "../../ingest/inbound/types";
import type { InboundSignal } from "./read-model";
import type { InboundQualityAssessment } from "./verdict-quality";

export type InboundSignalDeferralReason =
  "reply-to-header-not-retained" | "reply-to-domain-invalid" | "from-domain-unavailable";

export interface InboundSignalDeferral {
  readonly kind: "reply-to-mismatch";
  readonly status: "not-assessable";
  readonly reason: InboundSignalDeferralReason;
  readonly remediation: string;
}

export interface ReceiverEnrichmentObservation {
  readonly sourceHeader: AuthenticationObservation["sourceHeader"];
  readonly method: string;
  readonly result: string;
  readonly evaluatedBy: string;
  readonly provenance: "unverified-channel";
  readonly treatment: "observation-only";
}

export interface HighVolumeCorrespondent {
  readonly domain: string;
  readonly volume?: number;
}

/**
 * A registration date obtained from an authoritative RDAP lookup. The lookup
 * boundary owns fetch, cache and response-size controls; signal generation
 * only accepts this bounded projection.
 */
export interface InboundRdapRegistration {
  readonly source: "rdap";
  readonly registeredAt: string | null;
}

export interface InboundSignalInput {
  readonly subjectCorrespondentDomain?: string;
  readonly correspondentDomain?: string;
  readonly receiptId?: string;
  readonly observedAt?: string;
  readonly monitoredDomains: readonly string[];
  /** These values are already selected by the inventory layer as high volume. */
  readonly highVolumeCorrespondents?: readonly (string | HighVolumeCorrespondent)[];
  readonly headers: Partial<BoundedInboundHeaders>;
  readonly authentication?: ParsedAuthenticationEvidence | null;
  readonly quality?: InboundQualityAssessment | null;
  readonly registration?: InboundRdapRegistration | null;
  /** Undefined means the header was not retained by the current ingest seam. */
  readonly replyToDomain?: string | null;
  readonly replyToState?: "not-retained" | "available";
  readonly maxEditDistance?: 1 | 2;
}

export interface InboundSignalDetection {
  readonly signals: readonly InboundSignal[];
  /** Deferred checks are visible to a caller without manufacturing a DB signal row. */
  readonly deferred: readonly InboundSignalDeferral[];
  /** Receiver extensions are carried as observations, never as platform verdicts. */
  readonly receiverObservations: readonly ReceiverEnrichmentObservation[];
}

export interface InboundSignalStore {
  save(
    tenantId: string,
    signal: InboundSignal,
    dedupeKey?: string,
    receivingChannelId?: string | null,
    qualityStatus?: InboundQualityAssessment["status"] | null,
  ): Promise<void>;
}

export function createD1InboundSignalStore(database: TenantDatabase): InboundSignalStore {
  return {
    async save(
      tenantId,
      signal,
      dedupeKey = signal.id,
      receivingChannelId = null,
      qualityStatus = null,
    ) {
      const evidence = JSON.stringify(signal.evidence);
      if (new TextEncoder().encode(evidence).byteLength > 16_384) {
        throw new Error("inbound-signal-evidence-too-large");
      }
      await prepareTenantScoped(
        database,
        tenantId,
        `INSERT INTO inbound_signal (
           tenant_id, signal_id, kind, subject_correspondent_domain,
           evidence_json, observed_at, dedupe_key, receiving_channel_id, quality_status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`,
        [
          signal.id,
          signal.kind,
          signal.subjectCorrespondentDomain,
          evidence,
          signal.observedAt,
          dedupeKey,
          receivingChannelId,
          receivingChannelId === null && qualityStatus !== null ? "unavailable" : qualityStatus,
        ],
      ).run();
    },
  };
}

export type ReplyToMismatchResult =
  | {
      readonly status: "signal";
      readonly fromDomain: string;
      readonly replyToDomain: string;
    }
  | { readonly status: "none" }
  | InboundSignalDeferral;

const MAX_MONITORED_DOMAINS = 16;
const MAX_HIGH_VOLUME_DOMAINS = 32;
const MAX_PERMUTATION_CANDIDATES = 256;
const MAX_TECHNIQUES = 4;
const NEWLY_REGISTERED_MAX_AGE_DAYS = 30;
const DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
const TOKEN_PATTERN = /^[a-z][a-z0-9._-]{0,31}$/u;

/**
 * Detect all currently reachable header-only signals. The quality gate runs
 * first: downstream or unavailable evidence can only produce a visible
 * not-assessable signal, never a self-spoof or a lookalike verdict.
 */
export function detectInboundSignals(input: InboundSignalInput): readonly InboundSignal[] {
  return detectInboundSignalSet(input).signals;
}

export function detectInboundSignalSet(input: InboundSignalInput): InboundSignalDetection {
  const subjectDomain = normalizedDomain(
    input.subjectCorrespondentDomain ?? input.correspondentDomain ?? input.headers.senderDomain,
  );
  if (subjectDomain === null) {
    return Object.freeze({
      signals: Object.freeze([]),
      deferred: Object.freeze([]),
      receiverObservations: Object.freeze([]),
    });
  }
  const receiverObservations = receiverEnrichmentObservations(input.authentication);
  const registration = newlyRegisteredEvidence(input.registration, input.observedAt);
  const quality = input.quality;
  if (quality === undefined || quality === null || quality.status !== "assessable") {
    const status = quality?.status ?? "unavailable";
    const reason = quality?.reason ?? "mx-observation-unavailable";
    const remediation =
      quality?.remediation ??
      "Inbound evidence quality has not been established. No header-derived signal is scored until the receiving path is assessed.";
    return Object.freeze({
      signals: Object.freeze([
        signal(input, "not-assessable", subjectDomain, {
          qualityState: status,
          reason,
          remediation,
          excludedFromScores: true,
          excludedFromRates: true,
          receiverObservations,
        }),
        ...(registration === null
          ? []
          : [signal(input, "newly-registered", subjectDomain, registration)]),
      ]),
      deferred: Object.freeze([]),
      receiverObservations,
    });
  }

  const signals: InboundSignal[] = [];
  const monitoredDomains = boundedDomains(input.monitoredDomains, MAX_MONITORED_DOMAINS);
  const highVolumeDomains = boundedHighVolumeDomains(input.highVolumeCorrespondents);
  const senderDomain = normalizedDomain(input.headers.senderDomain);
  if (
    senderDomain === subjectDomain &&
    monitoredDomains.includes(senderDomain) &&
    reportsDmarcFailureForFrom(input.authentication, senderDomain)
  ) {
    signals.push(
      signal(input, "self-spoof", subjectDomain, {
        fromDomain: subjectDomain,
        monitoredDomain: subjectDomain,
        failingMethods: ["dmarc"],
        verdictProvenance: "unverified-channel",
        receiverObservations,
      }),
    );
  }

  const lookalike = lookalikeEvidence(
    subjectDomain,
    monitoredDomains,
    highVolumeDomains,
    input.maxEditDistance ?? 1,
  );
  if (lookalike !== null) {
    signals.push(signal(input, "lookalike", subjectDomain, { ...lookalike, receiverObservations }));
  }

  const replyTo = detectReplyToMismatch({
    ...(input.headers.replyToDomain === undefined
      ? {}
      : { replyToState: "available" as const, replyToDomain: input.headers.replyToDomain }),
    fromDomain: senderDomain,
    ...(input.replyToDomain === undefined ? {} : { replyToDomain: input.replyToDomain }),
    ...(input.replyToState === undefined ? {} : { replyToState: input.replyToState }),
  });
  const deferred: InboundSignalDeferral[] = [];
  if (replyTo.status === "signal") {
    signals.push(
      signal(input, "reply-to-mismatch", subjectDomain, {
        fromDomain: replyTo.fromDomain,
        replyToDomain: replyTo.replyToDomain,
        receiverObservations,
      }),
    );
  } else if (replyTo.status === "not-assessable") {
    deferred.push(replyTo);
  }

  if (registration !== null) {
    signals.push(signal(input, "newly-registered", subjectDomain, registration));
  }

  return Object.freeze({
    signals: Object.freeze(signals),
    deferred: Object.freeze(deferred),
    receiverObservations,
  });
}

function newlyRegisteredEvidence(
  registration: InboundRdapRegistration | null | undefined,
  observedAt: string | undefined,
): Readonly<Record<string, unknown>> | null {
  if (registration?.source !== "rdap" || registration.registeredAt === null) return null;
  const registeredAt = new Date(registration.registeredAt);
  const observed = observedAt === undefined ? null : new Date(observedAt);
  if (
    !Number.isFinite(registeredAt.getTime()) ||
    observed === null ||
    !Number.isFinite(observed.getTime())
  ) {
    return null;
  }
  const ageDays = Math.floor((observed.getTime() - registeredAt.getTime()) / 86_400_000);
  if (ageDays < 0 || ageDays > NEWLY_REGISTERED_MAX_AGE_DAYS) return null;
  return Object.freeze({
    registrationDate: registeredAt.toISOString(),
    registrationAgeDays: ageDays,
    source: "rdap",
  });
}

/**
 * Legacy and ambiguous copies without a retained domain remain unassessable.
 */
export function detectReplyToMismatch(input: {
  readonly fromDomain: string | null;
  readonly replyToDomain?: string | null;
  readonly replyToState?: "not-retained" | "available";
}): ReplyToMismatchResult {
  const fromDomain = normalizedDomain(input.fromDomain);
  if (fromDomain === null) {
    return Object.freeze({
      kind: "reply-to-mismatch",
      status: "not-assessable",
      reason: "from-domain-unavailable",
      remediation: "Retain a bounded From domain before evaluating Reply-To alignment.",
    });
  }
  if (input.replyToState !== "available") {
    return Object.freeze({
      kind: "reply-to-mismatch",
      status: "not-assessable",
      reason: "reply-to-header-not-retained",
      remediation:
        "Retain only the Reply-To domain at ingest before evaluating Reply-To alignment; do not infer it from absence.",
    });
  }
  if (input.replyToDomain === null || input.replyToDomain === undefined) {
    return Object.freeze({ status: "none" });
  }
  const replyToDomain = normalizedDomain(input.replyToDomain);
  if (replyToDomain === null) {
    return Object.freeze({
      kind: "reply-to-mismatch",
      status: "not-assessable",
      reason: "reply-to-domain-invalid",
      remediation: "Retain a syntactically valid Reply-To domain before evaluating alignment.",
    });
  }
  return replyToDomain === fromDomain
    ? Object.freeze({ status: "none" })
    : Object.freeze({ status: "signal", fromDomain, replyToDomain });
}

export function receiverEnrichmentObservations(
  evidence: ParsedAuthenticationEvidence | null | undefined,
): readonly ReceiverEnrichmentObservation[] {
  if (evidence === undefined || evidence === null) return Object.freeze([]);
  const observations = evidence.observations
    .filter((observation) => observation.resultClass !== "registered")
    .slice(0, 32)
    .map((observation) =>
      Object.freeze({
        sourceHeader: observation.sourceHeader,
        method: boundedToken(observation.method),
        result: boundedToken(observation.result),
        evaluatedBy: normalizedDomain(observation.evaluatedBy.identifier) ?? "not-supplied",
        provenance: "unverified-channel" as const,
        treatment: "observation-only" as const,
      }),
    );
  return Object.freeze(observations);
}

function reportsDmarcFailureForFrom(
  evidence: ParsedAuthenticationEvidence | null | undefined,
  fromDomain: string,
): boolean {
  let reportedFailure = false;
  for (const observation of evidence?.observations ?? []) {
    if (
      observation.sourceHeader !== "authentication-results" ||
      observation.resultClass !== "registered" ||
      observation.method !== "dmarc"
    ) {
      continue;
    }
    const fromIdentities = observation.identityProperties.filter(
      ({ ptype, property }) => ptype === "header" && property === "from",
    );
    if (
      fromIdentities.length === 0 ||
      !fromIdentities.every(({ identityDomain }) => normalizedDomain(identityDomain) === fromDomain)
    ) {
      continue;
    }
    // An individual SPF or DKIM failure does not establish failure for the
    // visible From domain. Nor can contradictory DMARC reports do so.
    if (observation.result !== "fail") return false;
    reportedFailure = true;
  }
  return reportedFailure;
}

function lookalikeEvidence(
  senderDomain: string,
  monitoredDomains: readonly string[],
  highVolumeDomains: readonly string[],
  maxEditDistance: 1 | 2,
): Readonly<Record<string, unknown>> | null {
  const matches: Array<{
    readonly targetDomain: string;
    readonly match: "permutation" | "edit-distance";
    readonly distance: number | null;
    readonly techniques: readonly LookalikeTechnique[];
  }> = [];
  const permutationMatches = new Map<string, Set<LookalikeTechnique>>();
  for (const target of monitoredDomains) {
    if (isSameOrSubdomain(senderDomain, target)) continue;
    let permutations: readonly { candidate: string; techniques: readonly LookalikeTechnique[] }[] =
      [];
    try {
      permutations = generateLookalikePermutations(target, {
        maxCandidates: MAX_PERMUTATION_CANDIDATES,
      });
    } catch {
      continue;
    }
    for (const permutation of permutations) {
      if (permutation.candidate !== senderDomain) continue;
      const techniques = permutationMatches.get(target) ?? new Set<LookalikeTechnique>();
      for (const technique of permutation.techniques.slice(0, MAX_TECHNIQUES))
        techniques.add(technique);
      permutationMatches.set(target, techniques);
    }
  }
  for (const [targetDomain, techniques] of permutationMatches) {
    matches.push({
      targetDomain,
      match: "permutation",
      distance: boundedLevenshtein(senderDomain, targetDomain, maxEditDistance),
      techniques: Object.freeze([...techniques].slice(0, MAX_TECHNIQUES)),
    });
  }

  const editDistanceTargets = [...new Set([...monitoredDomains, ...highVolumeDomains])];
  for (const targetDomain of editDistanceTargets) {
    if (
      isSameOrSubdomain(senderDomain, targetDomain) ||
      matches.some((match) => match.targetDomain === targetDomain)
    )
      continue;
    const distance = boundedLevenshtein(senderDomain, targetDomain, maxEditDistance);
    if (distance === null) continue;
    matches.push({
      targetDomain,
      match: "edit-distance",
      distance,
      techniques: Object.freeze([]),
    });
  }
  if (matches.length === 0) return null;
  return Object.freeze({
    candidateDomain: senderDomain,
    matches: Object.freeze(
      matches.slice(0, 16).map((match) =>
        Object.freeze({
          targetDomain: match.targetDomain,
          match: match.match,
          distance: match.distance,
          techniques: match.techniques,
        }),
      ),
    ),
  });
}

function signal(
  input: InboundSignalInput,
  kind: InboundSignal["kind"],
  subjectCorrespondentDomain: string,
  evidence: Readonly<Record<string, unknown>>,
): InboundSignal {
  const suppliedObservedAt = input.observedAt;
  const observedAt = validTimestamp(suppliedObservedAt)
    ? suppliedObservedAt
    : new Date(0).toISOString();
  const prefix = boundedIdentifier(input.receiptId ?? "inbound");
  const id = `${prefix}:${kind}:${subjectCorrespondentDomain}`.slice(0, 512);
  return Object.freeze({
    id,
    kind,
    subjectCorrespondentDomain,
    evidence: sanitizeEvidence(evidence),
    observedAt,
  });
}

function sanitizeEvidence(
  value: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 24)) {
    if (isForbiddenEvidenceKey(key)) continue;
    result[boundedIdentifier(key)] = sanitizeEvidenceValue(item);
  }
  return Object.freeze(result);
}

function sanitizeEvidenceValue(value: unknown): unknown {
  if (typeof value === "string") return value.slice(0, 253);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return Object.freeze(value.slice(0, 32).map(sanitizeEvidenceValue));
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const nested: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record).slice(0, 24)) {
      if (isForbiddenEvidenceKey(key)) continue;
      nested[boundedIdentifier(key)] = sanitizeEvidenceValue(item);
    }
    return Object.freeze(nested);
  }
  return null;
}

function isForbiddenEvidenceKey(value: string): boolean {
  return /(?:body|subject|raw|local[-_]?part|message[-_]?content|r2[-_]?key)/iu.test(value);
}

function boundedHighVolumeDomains(
  values: readonly (string | HighVolumeCorrespondent)[] | undefined,
): readonly string[] {
  return boundedDomains(
    (values ?? []).map((value) => (typeof value === "string" ? value : value.domain)),
    MAX_HIGH_VOLUME_DOMAINS,
  );
}

function boundedDomains(values: readonly string[], maximum: number): readonly string[] {
  return Object.freeze(
    [
      ...new Set(values.map(normalizedDomain).filter((value): value is string => value !== null)),
    ].slice(0, maximum),
  );
}

function normalizedDomain(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  return normalized.includes(".") && normalized.length <= 253 && DOMAIN_PATTERN.test(normalized)
    ? normalized
    : null;
}

function boundedToken(value: string): string {
  const normalized = value.trim().toLowerCase();
  return TOKEN_PATTERN.test(normalized) ? normalized : "untrusted-extension";
}

function boundedIdentifier(value: string): string {
  const normalized = value.trim().replace(/[^a-zA-Z0-9._:-]/gu, "-");
  return normalized.slice(0, 96) || "inbound";
}

function boundedLevenshtein(left: string, right: string, maximum: number): number | null {
  const leftCharacters = Array.from(left);
  const rightCharacters = Array.from(right);
  if (Math.abs(leftCharacters.length - rightCharacters.length) > maximum) return null;
  let previous = Array.from({ length: rightCharacters.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= leftCharacters.length; leftIndex += 1) {
    const current = [leftIndex];
    let rowMinimum = leftIndex;
    for (let rightIndex = 1; rightIndex <= rightCharacters.length; rightIndex += 1) {
      const cost = leftCharacters[leftIndex - 1] === rightCharacters[rightIndex - 1] ? 0 : 1;
      const value = Math.min(
        (current[rightIndex - 1] ?? maximum + 1) + 1,
        (previous[rightIndex] ?? maximum + 1) + 1,
        (previous[rightIndex - 1] ?? maximum + 1) + cost,
      );
      current.push(value);
      rowMinimum = Math.min(rowMinimum, value);
    }
    if (rowMinimum > maximum) return null;
    previous = current;
  }
  const distance = previous[rightCharacters.length];
  return distance !== undefined && distance <= maximum ? distance : null;
}

function isSameOrSubdomain(candidate: string, target: string): boolean {
  return candidate === target || candidate.endsWith(`.${target}`);
}

function validTimestamp(value: string | undefined): value is string {
  return value !== undefined && !Number.isNaN(Date.parse(value));
}
