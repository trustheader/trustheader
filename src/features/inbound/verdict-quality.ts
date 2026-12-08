import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import type { DomainDnsSnapshot } from "../../domains/snapshot";
import type { ParsedAuthenticationEvidence } from "../../ingest/inbound/authentication-results";
import type {
  BoundedInboundHeaders,
  InboundNotAssessableMessage,
} from "../../ingest/inbound/types";

export type InboundQualityStatus = "assessable" | "not-assessable" | "unavailable";

export type InboundQualityReason =
  | "gateway-in-path"
  | "forwarded-re-evaluation"
  | "missing-expected-headers"
  | "wrapper-only-evidence"
  | "receiving-route-unavailable"
  | "multiple-receiving-channels"
  | "unattributed-inbound-message"
  | "mx-observation-unavailable"
  | "no-evaluable-evidence";

export type InboundExpectedHeaderName =
  | "authentication-results"
  | "received-spf"
  | "arc-authentication-results"
  | "arc-seal";

export interface InboundMxObservation {
  /** The DNS observation is unavailable until a trusted resolver result is available. */
  readonly status?: "available" | "unavailable";
  readonly hosts: readonly string[];
  /** Provider MX names supplied by a trusted inbound setup path. */
  readonly expectedMailboxDomains?: readonly string[];
  /** Operator-approved gateway names from trusted setup state. */
  readonly skipListedGatewayDomains?: readonly string[];
}

export type TrustedInboundMxObservationReason =
  | "tenant-unavailable"
  | "receiving-domain-unavailable"
  | "clock-unavailable"
  | "mailbox-domains-unavailable"
  | "gateway-list-unavailable"
  | "snapshot-unavailable"
  | "snapshot-invalid"
  | "snapshot-tenant-mismatch"
  | "snapshot-domain-mismatch"
  | "snapshot-observation-invalid"
  | "snapshot-future"
  | "snapshot-stale"
  | "mx-records-unavailable"
  | "mx-records-invalid";

const trustedInboundMxObservationBrand: unique symbol = Symbol("trusted-inbound-mx-observation");

/**
 * A snapshot-derived MX observation whose tenant, receiving domain, freshness,
 * MX records and setup configuration have all been checked. The brand is
 * intentionally non-enumerable so it cannot be carried across a persistence
 * or Queue boundary by accident.
 */
export type TrustedInboundMxObservation = InboundMxObservation & {
  readonly status: "available" | "unavailable";
  readonly tenantId: string;
  readonly receivingDomain: string;
  readonly observedAt: string | null;
  readonly source: "domain-dns-snapshot";
  readonly unavailableReason: TrustedInboundMxObservationReason | null;
  readonly [trustedInboundMxObservationBrand]: true;
};

export interface TrustedInboundMxObservationInput {
  readonly tenantId: string;
  readonly receivingDomain: string;
  readonly snapshot: DomainDnsSnapshot | null | undefined;
  /** Must be supplied by trusted provider setup; an empty list is unavailable. */
  readonly expectedMailboxDomains?: readonly string[];
  /** Must be supplied by trusted operator setup; an empty list is valid. */
  readonly skipListedGatewayDomains?: readonly string[];
  readonly now?: Date | string;
}

export interface InboundQualityInput {
  /**
   * Production composition must use this snapshot-derived value. The legacy
   * `mxObservation` field remains for pure callers and compatibility fixtures.
   */
  readonly trustedMxObservation?: TrustedInboundMxObservation | null;
  readonly mxObservation?: InboundMxObservation | null;
  /** Short alias useful to callers that already call the value `mx`. */
  readonly mx?: InboundMxObservation | null;
  readonly headers?: Partial<BoundedInboundHeaders> | null;
  readonly authentication?: ParsedAuthenticationEvidence | null;
  readonly expectedHeaders?: readonly InboundExpectedHeaderName[];
  readonly expectedMailboxDomains?: readonly string[];
  readonly skipListedGatewayDomains?: readonly string[];
  readonly classification?: "journal-wrapper" | "dual-delivery" | "ordinary-mail";
  /** Set by the ingest classifier when a wrapper survived but its message headers did not. */
  readonly wrapperOnly?: boolean;
  /** A caller may supply this when ARC/forwarding was identified outside the header parser. */
  readonly forwardedReevaluation?: boolean;
}

export interface InboundQualityAssessment {
  readonly status: InboundQualityStatus;
  /** Alias retained in the response contract so a renderer cannot omit the state. */
  readonly qualityState: InboundQualityStatus;
  readonly reason: InboundQualityReason | null;
  readonly remediation: string;
  readonly scoreable: boolean;
  readonly exclusion: {
    readonly fromScores: boolean;
    readonly fromRates: boolean;
    readonly visible: true;
    readonly detail: string | null;
  };
  /** Only bounded domains, counts and fixed labels are retained here. */
  readonly evidence: Readonly<Record<string, unknown>>;
}

export interface InboundAssessabilityState {
  readonly tenantId: string;
  readonly status: InboundQualityStatus;
  readonly assessedAt: string;
  readonly reason: InboundQualityReason | null;
  readonly remediation: string;
}

export interface InboundAssessabilityStore {
  load(tenantId: string): Promise<InboundAssessabilityState | null>;
  save(
    tenantId: string,
    assessment: InboundQualityAssessment,
    assessedAt: string,
    receivingChannelId?: string | null,
  ): Promise<void>;
}

export interface InboundQualityPersistenceInput extends InboundQualityInput {
  readonly tenantId: string;
  readonly store: InboundAssessabilityStore;
  readonly assessedAt?: string;
  /** Explicit trusted Queue identity; nullable only for historical or unattributed state. */
  readonly receivingChannelId?: string | null;
}

export type InboundVerdictOutcome = "pass" | "fail" | "none" | "not-assessable";

export interface InboundVerdictSummary {
  readonly qualityState: InboundQualityStatus;
  readonly observed: Readonly<Record<InboundVerdictOutcome, number>>;
  readonly included: {
    readonly pass: number;
    readonly fail: number;
  };
  readonly eligibleCount: number;
  readonly excludedCount: number;
  readonly excludedFromScores: boolean;
  readonly excludedFromRates: boolean;
  readonly exclusionVisible: true;
  readonly passRate: number | null;
  readonly score: number | null;
}

const DEFAULT_EXPECTED_HEADERS: readonly InboundExpectedHeaderName[] = Object.freeze([
  "authentication-results",
]);
const MAX_DOMAINS = 16;
const MAX_REASON_BYTES = 1_024;
const INBOUND_MX_STALE_AFTER_HOURS = 36;
const MAX_TENANT_ID_LENGTH = 256;
const DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;

/** @public */
export const INBOUND_MX_OBSERVATION_STALE_AFTER_HOURS = INBOUND_MX_STALE_AFTER_HOURS;

/**
 * Build the only MX observation that the processor should use for inbound
 * verdict quality. All rejection paths return a branded unavailable value so
 * a missing, stale or malformed snapshot cannot become a passing score.
 */
export function createTrustedInboundMxObservation(
  input: TrustedInboundMxObservationInput,
): TrustedInboundMxObservation {
  const tenantId = normalizedTenantId(input.tenantId);
  if (tenantId === null) {
    return unavailableTrustedMxObservation("", "", [], [], "tenant-unavailable");
  }
  const receivingDomain = normalizedDomain(input.receivingDomain);
  if (receivingDomain === null) {
    return unavailableTrustedMxObservation(tenantId, "", [], [], "receiving-domain-unavailable");
  }

  const expectedMailboxDomains = configuredDomains(input.expectedMailboxDomains, false);
  if (expectedMailboxDomains === null) {
    return unavailableTrustedMxObservation(
      tenantId,
      receivingDomain,
      [],
      [],
      "mailbox-domains-unavailable",
    );
  }
  const skipListedGatewayDomains = configuredDomains(input.skipListedGatewayDomains, true);
  if (skipListedGatewayDomains === null) {
    return unavailableTrustedMxObservation(
      tenantId,
      receivingDomain,
      expectedMailboxDomains,
      [],
      "gateway-list-unavailable",
    );
  }

  const now = observationTime(input.now);
  if (now === null) {
    return unavailableTrustedMxObservation(
      tenantId,
      receivingDomain,
      expectedMailboxDomains,
      skipListedGatewayDomains,
      "clock-unavailable",
    );
  }

  const snapshot = input.snapshot;
  if (snapshot === null || snapshot === undefined) {
    return unavailableTrustedMxObservation(
      tenantId,
      receivingDomain,
      expectedMailboxDomains,
      skipListedGatewayDomains,
      "snapshot-unavailable",
    );
  }
  if (!isObjectRecord(snapshot)) {
    return unavailableTrustedMxObservation(
      tenantId,
      receivingDomain,
      expectedMailboxDomains,
      skipListedGatewayDomains,
      "snapshot-invalid",
    );
  }
  if (snapshot.tenantId !== tenantId) {
    return unavailableTrustedMxObservation(
      tenantId,
      receivingDomain,
      expectedMailboxDomains,
      skipListedGatewayDomains,
      "snapshot-tenant-mismatch",
    );
  }
  if (normalizedDomain(snapshot.domain) !== receivingDomain) {
    return unavailableTrustedMxObservation(
      tenantId,
      receivingDomain,
      expectedMailboxDomains,
      skipListedGatewayDomains,
      "snapshot-domain-mismatch",
    );
  }

  const observedAt = canonicalObservationTime(snapshot.observedAt);
  if (observedAt === null) {
    return unavailableTrustedMxObservation(
      tenantId,
      receivingDomain,
      expectedMailboxDomains,
      skipListedGatewayDomains,
      "snapshot-observation-invalid",
    );
  }
  const observedMillis = Date.parse(observedAt);
  if (observedMillis > now) {
    return unavailableTrustedMxObservation(
      tenantId,
      receivingDomain,
      expectedMailboxDomains,
      skipListedGatewayDomains,
      "snapshot-future",
    );
  }
  if (now - observedMillis > INBOUND_MX_STALE_AFTER_HOURS * 60 * 60 * 1_000) {
    return unavailableTrustedMxObservation(
      tenantId,
      receivingDomain,
      expectedMailboxDomains,
      skipListedGatewayDomains,
      "snapshot-stale",
    );
  }

  const hosts = snapshotMxHosts(snapshot.records, receivingDomain);
  if (hosts.status !== "available") {
    return unavailableTrustedMxObservation(
      tenantId,
      receivingDomain,
      expectedMailboxDomains,
      skipListedGatewayDomains,
      hosts.reason,
    );
  }

  return trustedMxObservation({
    status: "available",
    tenantId,
    receivingDomain,
    observedAt,
    hosts: hosts.hosts,
    expectedMailboxDomains,
    skipListedGatewayDomains,
    unavailableReason: null,
  });
}

/**
 * Decide whether inbound verdicts can be used for posture or rates.
 *
 * The function is deliberately conservative. A missing resolver result,
 * missing receiver headers, a wrapper without its embedded headers, or
 * evidence from a downstream ARC hop produces a visible non-assessable state;
 * it never becomes a failing or passing score by accident.
 */
export function assessInboundEvidence(input: InboundQualityInput): InboundQualityAssessment {
  const mx = selectedMxObservation(input);
  const trustedMxSelected = input.trustedMxObservation !== undefined;
  const headers = input.headers ?? {};
  const expectedHeaders = boundedExpectedHeaders(input.expectedHeaders);
  const hosts = boundedDomains(mx?.hosts ?? []);
  const expectedMailboxDomains = boundedDomains(
    trustedMxSelected
      ? (mx?.expectedMailboxDomains ?? [])
      : (input.expectedMailboxDomains ?? mx?.expectedMailboxDomains ?? []),
  );
  const skipListedGatewayDomains = boundedDomains(
    trustedMxSelected
      ? (mx?.skipListedGatewayDomains ?? [])
      : (input.skipListedGatewayDomains ?? mx?.skipListedGatewayDomains ?? []),
  );
  const authentication = input.authentication;
  const evaluatorDomains = boundedDomains([
    ...(authentication?.observations.map((observation) => observation.evaluatedBy.identifier) ??
      []),
    ...headerEvaluatorDomains(headers),
  ]);
  const presentHeaders = expectedHeaders.filter((name) =>
    headerPresent(name, headers, authentication),
  );
  const mailboxHosts = hosts.filter((host) =>
    expectedMailboxDomains.some((expected) => sameOrSubdomain(host, expected)),
  );
  const nonMailboxHosts = hosts.filter((host) => !mailboxHosts.includes(host));
  const gatewayPatternHosts = nonMailboxHosts.filter(looksLikeGatewayHost);
  const skipListedHosts = nonMailboxHosts.filter((host) =>
    skipListedGatewayDomains.some((listed) => sameOrSubdomain(host, listed)),
  );
  const gatewaySkipListed =
    nonMailboxHosts.length > 0 && skipListedHosts.length === nonMailboxHosts.length;
  const directMailboxTarget = mailboxHosts.length > 0;
  const evaluatorMatchesExpected = evaluatorDomains.some((evaluator) =>
    expectedMailboxDomains.some((expected) => sameOrSubdomain(evaluator, expected)),
  );
  const evaluatorDiffersFromMx = evaluatorDomains.some(
    (evaluator) => !hosts.some((host) => sameOrSubdomain(evaluator, host)),
  );
  const gatewayEvidencePattern =
    gatewayPatternHosts.length > 0 ||
    evaluatorDiffersFromMx ||
    (expectedMailboxDomains.length > 0 && evaluatorMatchesExpected && !directMailboxTarget);
  const expectedMailboxPathMismatch =
    expectedMailboxDomains.length > 0 &&
    nonMailboxHosts.some((host) => !skipListedHosts.includes(host));

  const evidence = boundedEvidence({
    mxHosts: hosts,
    expectedMailboxDomains,
    skipListedGatewayDomains,
    evaluatorDomains,
    gatewayPatternHosts,
    expectedHeaders,
    presentHeaders,
    directMailboxTarget,
    gatewaySkipListed,
    forwardedReevaluation: input.forwardedReevaluation === true,
    wrapperOnly: input.wrapperOnly === true,
  });

  if (mx?.status === "unavailable" || mx === undefined || mx === null || hosts.length === 0) {
    return quality(
      "unavailable",
      unavailableReasonFor(mx, trustedMxSelected),
      unavailableRemediationFor(mx, trustedMxSelected),
      evidence,
    );
  }

  if (
    input.wrapperOnly === true ||
    (input.classification === "journal-wrapper" && presentHeaders.length === 0)
  ) {
    return quality(
      "not-assessable",
      "wrapper-only-evidence",
      "The inbound copy contains only a wrapper. Preserve and deliver the original message headers before relying on its verdicts.",
      evidence,
    );
  }

  if (input.forwardedReevaluation === true || hasForwardingEvidence(headers, authentication)) {
    return quality(
      "not-assessable",
      "forwarded-re-evaluation",
      "This copy carries downstream forwarding or ARC evidence. Assess the original receiving hop separately; downstream verdicts are excluded from posture and rates.",
      evidence,
    );
  }

  if (presentHeaders.length < expectedHeaders.length) {
    return quality(
      "not-assessable",
      "missing-expected-headers",
      "The receiving path did not preserve the expected authentication headers. Configure header preservation and repeat the bounded test before scoring inbound mail.",
      evidence,
    );
  }

  if (!gatewaySkipListed && (expectedMailboxPathMismatch || gatewayEvidencePattern)) {
    return quality(
      "not-assessable",
      "gateway-in-path",
      "The monitored domain's MX and receiver evidence indicate an intermediate gateway that is not skip-listed. Point MX at the mailbox provider or configure the approved gateway to preserve original evaluation.",
      evidence,
    );
  }

  if (
    authentication !== undefined &&
    authentication !== null &&
    !hasEvaluableObservation(authentication)
  ) {
    return quality(
      "not-assessable",
      "no-evaluable-evidence",
      "No evaluable authentication result was retained. Treat the inbound population as not assessable until a bounded receiver verdict is present.",
      evidence,
    );
  }

  return quality(
    "assessable",
    null,
    "Inbound evidence is assessable for this receiving path.",
    evidence,
  );
}

/** Persist the state only after the quality decision has been made. */
export async function persistInboundQuality(
  input: InboundQualityPersistenceInput,
): Promise<InboundQualityAssessment> {
  const assessment = assessInboundEvidence(input);
  const assessedAt = input.assessedAt ?? new Date().toISOString();
  validTimestamp(assessedAt);
  await input.store.save(input.tenantId, assessment, assessedAt, input.receivingChannelId ?? null);
  return assessment;
}

/** Persist the fixed no-content outcome carried by InboundNotAssessableMessage. */
export async function persistInboundNotAssessableMessage(
  message: InboundNotAssessableMessage,
  store: InboundAssessabilityStore,
): Promise<InboundQualityAssessment> {
  validTimestamp(message.receivedAt);
  const assessment = quality("not-assessable", message.reason, remediationFor(message.reason), {});
  // The DLQ record is a failure notice, not a channel assessment. Keep only
  // the conservative compatibility singleton; never advance keyed state.
  await store.save(message.tenantId, assessment, message.receivedAt, null);
  return assessment;
}

/**
 * Apply the quality state to a verdict population. A not-assessable tenant has
 * no eligible numerator or denominator, even if its embedded headers say pass.
 */
export function summariseInboundVerdicts(
  assessment: InboundQualityAssessment,
  outcomes: readonly InboundVerdictOutcome[],
): InboundVerdictSummary {
  const observed = {
    pass: 0,
    fail: 0,
    none: 0,
    "not-assessable": 0,
  } satisfies Record<InboundVerdictOutcome, number>;
  for (const outcome of outcomes) {
    if (outcome in observed) observed[outcome] += 1;
  }

  if (assessment.status !== "assessable") {
    return Object.freeze({
      qualityState: assessment.status,
      observed: Object.freeze(observed),
      included: Object.freeze({ pass: 0, fail: 0 }),
      eligibleCount: 0,
      excludedCount: outcomes.length,
      excludedFromScores: true,
      excludedFromRates: true,
      exclusionVisible: true,
      passRate: null,
      score: null,
    });
  }

  const included = { pass: observed.pass, fail: observed.fail };
  const eligibleCount = included.pass + included.fail;
  const excludedCount = outcomes.length - eligibleCount;
  const passRate = eligibleCount === 0 ? null : included.pass / eligibleCount;
  return Object.freeze({
    qualityState: assessment.status,
    observed: Object.freeze(observed),
    included: Object.freeze(included),
    eligibleCount,
    excludedCount,
    excludedFromScores: false,
    excludedFromRates: false,
    exclusionVisible: true,
    passRate,
    score: passRate === null ? null : Math.round(passRate * 100),
  });
}

/**
 * A small predicate for callers building other rates or posture scores.
 * @public
 */
export function isInboundVerdictIncluded(
  assessment: InboundQualityAssessment,
  outcome: InboundVerdictOutcome,
): boolean {
  return assessment.status === "assessable" && (outcome === "pass" || outcome === "fail");
}

export function createD1InboundAssessabilityStore(
  database: TenantDatabase,
): InboundAssessabilityStore & {
  loadChannel(tenantId: string, channelId: string): Promise<InboundAssessabilityState>;
} {
  return {
    async loadChannel(tenantId, channelId) {
      const row = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT state.tenant_id, state.status, state.assessed_at, state.reason,
                channel.opt_in_state, route.updated_at AS route_updated_at
           FROM inbound_channel_v2 AS channel
           LEFT JOIN inbound_channel_assessability AS state
             ON state.tenant_id = channel.tenant_id AND state.channel_id = channel.channel_id
           LEFT JOIN inbound_receiving_route_v2 AS route
             ON route.tenant_id = channel.tenant_id AND route.channel_id = channel.channel_id
            AND EXISTS (SELECT 1 FROM monitored_domain AS domain
                         WHERE domain.tenant_id = route.tenant_id
                           AND domain.domain = route.receiving_domain AND domain.is_active = 1)
          WHERE channel.tenant_id = ? AND channel.channel_id = ?`,
        [channelId],
      ).first();
      if (row === null || typeof row !== "object" || Array.isArray(row)) {
        return unavailableAssessability(tenantId, "receiving-route-unavailable");
      }
      const record = row as Record<string, unknown>;
      if (record.opt_in_state !== "enabled" || typeof record.route_updated_at !== "string") {
        return unavailableAssessability(tenantId, "receiving-route-unavailable");
      }
      if (record.status === null) {
        return unavailableAssessability(tenantId, "unattributed-inbound-message");
      }
      const state = assessabilityFromRow(row, tenantId);
      if (
        Date.parse(record.route_updated_at) > Date.parse(state.assessedAt) ||
        !Number.isFinite(Date.parse(record.route_updated_at))
      ) {
        return unavailableAssessability(tenantId, "receiving-route-unavailable");
      }
      return state;
    },
    async load(tenantId) {
      const enabledChannels = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT channel_id
           FROM inbound_channel_v2
          WHERE tenant_id = ? AND opt_in_state = 'enabled'
          LIMIT 2`,
      ).all();
      const channelIds = enabledChannels.results.map((row) =>
        row !== null && typeof row === "object" && !Array.isArray(row)
          ? (row as Record<string, unknown>).channel_id
          : null,
      );
      if (channelIds.length !== 1 || typeof channelIds[0] !== "string") {
        return unavailableAssessability(
          tenantId,
          channelIds.length > 1 ? "multiple-receiving-channels" : "receiving-route-unavailable",
        );
      }
      const channelId = channelIds[0];
      const row = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, status, assessed_at, reason, receiving_channel_id
           FROM inbound_assessability
          WHERE tenant_id = ?
          LIMIT 1`,
      ).first();
      if (row === null) return null;
      if (
        typeof row !== "object" ||
        Array.isArray(row) ||
        (row as Record<string, unknown>).receiving_channel_id !== channelId
      ) {
        return unavailableAssessability(tenantId, "unattributed-inbound-message");
      }
      const state = assessabilityFromRow(row, tenantId);
      if (state.status !== "assessable") return state;
      const route = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT route.updated_at
           FROM inbound_receiving_route_v2 AS route
           JOIN monitored_domain AS domain
             ON domain.tenant_id = route.tenant_id
            AND domain.domain = route.receiving_domain
            AND domain.is_active = 1
          WHERE route.tenant_id = ? AND route.channel_id = ?`,
        [channelId],
      ).first();
      const routeUpdatedAt =
        route !== null && typeof route === "object" && !Array.isArray(route)
          ? (route as Record<string, unknown>).updated_at
          : null;
      if (
        route === null ||
        typeof route !== "object" ||
        Array.isArray(route) ||
        typeof routeUpdatedAt !== "string" ||
        Number.isNaN(Date.parse(routeUpdatedAt)) ||
        Date.parse(routeUpdatedAt) > Date.parse(state.assessedAt)
      ) {
        return unavailableAssessability(tenantId, "receiving-route-unavailable");
      }
      return state;
    },
    async save(tenantId, assessment, assessedAt, receivingChannelId = null) {
      validTimestamp(assessedAt);
      const reason = assessment.reason;
      if (reason !== null && byteLength(reason) > MAX_REASON_BYTES) {
        throw new Error("inbound-assessability-reason-too-large");
      }
      if (receivingChannelId !== null) {
        // At equal instants the less optimistic status wins, then the reason
        // sorts lexically. Replays therefore converge regardless of Queue order.
        await prepareTenantScoped(
          database,
          tenantId,
          `INSERT INTO inbound_channel_assessability (
             tenant_id, channel_id, status, assessed_at, reason
           ) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, channel_id) DO UPDATE SET
             status = excluded.status,
             assessed_at = excluded.assessed_at,
             reason = excluded.reason
           WHERE julianday(excluded.assessed_at) > julianday(inbound_channel_assessability.assessed_at)
              OR (julianday(excluded.assessed_at) = julianday(inbound_channel_assessability.assessed_at)
                  AND (CASE excluded.status WHEN 'unavailable' THEN 3 WHEN 'not-assessable' THEN 2 ELSE 1 END >
                       CASE inbound_channel_assessability.status WHEN 'unavailable' THEN 3 WHEN 'not-assessable' THEN 2 ELSE 1 END
                       OR (excluded.status = inbound_channel_assessability.status
                           AND COALESCE(excluded.reason, '') > COALESCE(inbound_channel_assessability.reason, ''))))`,
          [receivingChannelId, assessment.status, assessedAt, reason],
        ).run();
      }
      await prepareTenantScoped(
        database,
        tenantId,
        `INSERT INTO inbound_assessability (
           tenant_id, status, assessed_at, reason, receiving_channel_id
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id) DO UPDATE SET
           status = excluded.status,
           assessed_at = excluded.assessed_at,
           reason = excluded.reason,
           receiving_channel_id = excluded.receiving_channel_id
         WHERE julianday(excluded.assessed_at) > julianday(inbound_assessability.assessed_at)
            OR (julianday(excluded.assessed_at) = julianday(inbound_assessability.assessed_at)
                AND (CASE excluded.status WHEN 'unavailable' THEN 3 WHEN 'not-assessable' THEN 2 ELSE 1 END >
                     CASE inbound_assessability.status WHEN 'unavailable' THEN 3 WHEN 'not-assessable' THEN 2 ELSE 1 END
                     OR (excluded.status = inbound_assessability.status
                         AND COALESCE(excluded.reason, '') > COALESCE(inbound_assessability.reason, ''))))`,
        [assessment.status, assessedAt, reason, receivingChannelId],
      ).run();
    },
  };
}

function unavailableAssessability(
  tenantId: string,
  reason:
    | "multiple-receiving-channels"
    | "receiving-route-unavailable"
    | "unattributed-inbound-message",
): InboundAssessabilityState {
  return Object.freeze({
    tenantId,
    status: "unavailable",
    assessedAt: new Date(0).toISOString(),
    reason,
    remediation: remediationFor(reason),
  });
}

function selectedMxObservation(
  input: InboundQualityInput,
): InboundMxObservation | null | undefined {
  if (input.trustedMxObservation !== undefined) {
    return isTrustedInboundMxObservation(input.trustedMxObservation)
      ? input.trustedMxObservation
      : null;
  }
  return input.mxObservation ?? input.mx;
}

function unavailableReasonFor(
  observation: InboundMxObservation | null | undefined,
  trustedMxSelected: boolean,
): InboundQualityReason {
  if (
    trustedMxSelected &&
    isTrustedInboundMxObservation(observation) &&
    observation.unavailableReason === "receiving-domain-unavailable"
  ) {
    return "receiving-route-unavailable";
  }
  return "mx-observation-unavailable";
}

function unavailableRemediationFor(
  observation: InboundMxObservation | null | undefined,
  trustedMxSelected: boolean,
): string {
  return unavailableReasonFor(observation, trustedMxSelected) === "receiving-route-unavailable"
    ? "Configure the tenant's trusted receiving route before scoring inbound mail."
    : "MX observation is unavailable or empty. No inbound verdict or score is produced until the receiving path can be checked.";
}

function isTrustedInboundMxObservation(value: unknown): value is TrustedInboundMxObservation {
  if (
    !isObjectRecord(value) ||
    (value as { readonly [trustedInboundMxObservationBrand]?: unknown })[
      trustedInboundMxObservationBrand
    ] !== true
  ) {
    return false;
  }
  const missingReceivingRoute =
    value.status === "unavailable" &&
    value.receivingDomain === "" &&
    value.unavailableReason === "receiving-domain-unavailable";
  if (
    (value.status !== "available" && value.status !== "unavailable") ||
    value.source !== "domain-dns-snapshot" ||
    normalizedTenantId(value.tenantId) !== value.tenantId ||
    (!missingReceivingRoute && normalizedDomain(value.receivingDomain) !== value.receivingDomain) ||
    (value.observedAt !== null &&
      canonicalObservationTime(value.observedAt) !== value.observedAt) ||
    !Array.isArray(value.hosts) ||
    !Array.isArray(value.expectedMailboxDomains) ||
    !Array.isArray(value.skipListedGatewayDomains) ||
    !value.hosts.every((host) => normalizedDomain(host) === host) ||
    !value.expectedMailboxDomains.every((domain) => normalizedDomain(domain) === domain) ||
    !value.skipListedGatewayDomains.every((domain) => normalizedDomain(domain) === domain)
  ) {
    return false;
  }
  if (
    value.status === "available" &&
    (value.hosts.length === 0 || value.unavailableReason !== null || value.observedAt === null)
  ) {
    return false;
  }
  if (
    value.status === "unavailable" &&
    (value.hosts.length !== 0 || !isTrustedInboundMxObservationReason(value.unavailableReason))
  ) {
    return false;
  }
  return true;
}

function isTrustedInboundMxObservationReason(
  value: unknown,
): value is TrustedInboundMxObservationReason {
  return (
    value === "tenant-unavailable" ||
    value === "receiving-domain-unavailable" ||
    value === "clock-unavailable" ||
    value === "mailbox-domains-unavailable" ||
    value === "gateway-list-unavailable" ||
    value === "snapshot-unavailable" ||
    value === "snapshot-invalid" ||
    value === "snapshot-tenant-mismatch" ||
    value === "snapshot-domain-mismatch" ||
    value === "snapshot-observation-invalid" ||
    value === "snapshot-future" ||
    value === "snapshot-stale" ||
    value === "mx-records-unavailable" ||
    value === "mx-records-invalid"
  );
}

function trustedMxObservation(value: {
  readonly status: TrustedInboundMxObservation["status"];
  readonly tenantId: string;
  readonly receivingDomain: string;
  readonly observedAt: string | null;
  readonly hosts: readonly string[];
  readonly expectedMailboxDomains: readonly string[];
  readonly skipListedGatewayDomains: readonly string[];
  readonly unavailableReason: TrustedInboundMxObservationReason | null;
}): TrustedInboundMxObservation {
  const observation = { ...value, source: "domain-dns-snapshot" as const };
  Object.defineProperty(observation, trustedInboundMxObservationBrand, {
    configurable: false,
    enumerable: false,
    value: true,
    writable: false,
  });
  return Object.freeze(observation) as TrustedInboundMxObservation;
}

function unavailableTrustedMxObservation(
  tenantId: string,
  receivingDomain: string,
  expectedMailboxDomains: readonly string[],
  skipListedGatewayDomains: readonly string[],
  unavailableReason: TrustedInboundMxObservationReason,
): TrustedInboundMxObservation {
  return trustedMxObservation({
    status: "unavailable",
    tenantId,
    receivingDomain,
    observedAt: null,
    hosts: Object.freeze([]),
    expectedMailboxDomains: Object.freeze([...expectedMailboxDomains]),
    skipListedGatewayDomains: Object.freeze([...skipListedGatewayDomains]),
    unavailableReason,
  });
}

function configuredDomains(value: unknown, allowEmpty: boolean): readonly string[] | null {
  if (!Array.isArray(value) || value.length > MAX_DOMAINS) return null;
  if (!allowEmpty && value.length === 0) return null;
  const domains: string[] = [];
  for (const candidate of value) {
    const domain = normalizedDomain(candidate);
    if (domain === null) return null;
    if (!domains.includes(domain)) domains.push(domain);
  }
  if (!allowEmpty && domains.length === 0) return null;
  return Object.freeze(domains);
}

function snapshotMxHosts(
  records: unknown,
  receivingDomain: string,
):
  | { readonly status: "available"; readonly hosts: readonly string[] }
  | { readonly status: "unavailable"; readonly reason: "mx-records-unavailable" }
  | { readonly status: "unavailable"; readonly reason: "mx-records-invalid" } {
  if (!Array.isArray(records)) {
    return { status: "unavailable", reason: "mx-records-invalid" };
  }
  const mxRecords: Record<string, unknown>[] = [];
  for (const record of records) {
    if (!isObjectRecord(record)) {
      return { status: "unavailable", reason: "mx-records-invalid" };
    }
    if (record.recordKind === "mx") mxRecords.push(record);
  }
  if (mxRecords.length === 0) {
    return { status: "unavailable", reason: "mx-records-unavailable" };
  }
  if (mxRecords.length > MAX_DOMAINS) {
    return { status: "unavailable", reason: "mx-records-invalid" };
  }

  const hosts: string[] = [];
  for (const record of mxRecords) {
    if (
      record.recordType !== "MX" ||
      normalizedDomain(record.lookupName) !== receivingDomain ||
      record.selectorKey !== "" ||
      !Number.isSafeInteger(record.answerIndex) ||
      (record.answerIndex as number) < 0
    ) {
      return { status: "unavailable", reason: "mx-records-invalid" };
    }
    if (record.state === "absent" || record.state === "unresolved") {
      return { status: "unavailable", reason: "mx-records-unavailable" };
    }
    if (record.state !== "present") {
      return { status: "unavailable", reason: "mx-records-invalid" };
    }
    if (record.errorCode !== null || typeof record.value !== "string") {
      return { status: "unavailable", reason: "mx-records-invalid" };
    }
    const parsed = parseSnapshotMxValue(record.value);
    if (
      parsed === null ||
      record.preference !== parsed.preference ||
      !Number.isSafeInteger(record.preference)
    ) {
      return { status: "unavailable", reason: "mx-records-invalid" };
    }
    const host = normalizedDomain(parsed.host);
    if (host === null) {
      return { status: "unavailable", reason: "mx-records-invalid" };
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  if (hosts.length === 0) {
    return { status: "unavailable", reason: "mx-records-unavailable" };
  }
  return { status: "available", hosts: Object.freeze(hosts) };
}

function parseSnapshotMxValue(
  value: string,
): { readonly preference: number; readonly host: string } | null {
  const match = /^(\d{1,5})[ \t]+([^\s]+)\.?$/u.exec(value.trim());
  if (match === null || match[1] === undefined || match[2] === undefined) return null;
  const preference = Number(match[1]);
  if (!Number.isSafeInteger(preference) || preference > 65_535) return null;
  return { preference, host: match[2] };
}

function normalizedTenantId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length > 0 &&
    normalized.length <= MAX_TENANT_ID_LENGTH &&
    !hasControlCharacter(normalized)
    ? normalized
    : null;
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
}

function observationTime(value: Date | string | undefined): number | null {
  const date = value === undefined ? new Date() : value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.getTime() : null;
}

function canonicalObservationTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function quality(
  status: InboundQualityStatus,
  reason: InboundQualityReason | null,
  remediation: string,
  evidence: Readonly<Record<string, unknown>>,
): InboundQualityAssessment {
  const excluded = status !== "assessable";
  return Object.freeze({
    status,
    qualityState: status,
    reason,
    remediation,
    scoreable: !excluded,
    exclusion: Object.freeze({
      fromScores: excluded,
      fromRates: excluded,
      visible: true,
      detail: excluded
        ? "This population is excluded from inbound scores and rates because its evidence quality is not assessable."
        : null,
    }),
    evidence,
  });
}

function boundedEvidence(value: Record<string, unknown>): Readonly<Record<string, unknown>> {
  return Object.freeze(value);
}

function boundedExpectedHeaders(
  values: readonly InboundExpectedHeaderName[] | undefined,
): readonly InboundExpectedHeaderName[] {
  const selected = values === undefined || values.length === 0 ? DEFAULT_EXPECTED_HEADERS : values;
  return Object.freeze(
    [
      ...new Set(
        selected.filter((value): value is InboundExpectedHeaderName => isExpectedHeader(value)),
      ),
    ].slice(0, 4),
  );
}

function headerPresent(
  name: InboundExpectedHeaderName,
  headers: Partial<BoundedInboundHeaders>,
  authentication: ParsedAuthenticationEvidence | null | undefined,
): boolean {
  const present = (value: unknown): boolean => Array.isArray(value) && value.length > 0;
  switch (name) {
    case "authentication-results":
      return (
        present(headers.authenticationResults) ||
        authentication?.observations.some(
          (observation) => observation.sourceHeader === "authentication-results",
        ) === true
      );
    case "received-spf":
      return (
        present(headers.receivedSpf) ||
        authentication?.observations.some(
          (observation) => observation.sourceHeader === "received-spf",
        ) === true
      );
    case "arc-authentication-results":
      return (
        present(headers.arcAuthenticationResults) ||
        authentication?.observations.some(
          (observation) => observation.sourceHeader === "arc-authentication-results",
        ) === true
      );
    case "arc-seal":
      return present(headers.arcSeals);
  }
}

function hasForwardingEvidence(
  headers: Partial<BoundedInboundHeaders>,
  authentication: ParsedAuthenticationEvidence | null | undefined,
): boolean {
  return (
    (Array.isArray(headers.arcAuthenticationResults) &&
      headers.arcAuthenticationResults.length > 0) ||
    (Array.isArray(headers.arcSeals) && headers.arcSeals.length > 0) ||
    authentication?.observations.some(
      (observation) => observation.sourceHeader === "arc-authentication-results",
    ) === true ||
    (authentication?.arcExplanation !== null && authentication?.arcExplanation !== undefined)
  );
}

function hasEvaluableObservation(authentication: ParsedAuthenticationEvidence): boolean {
  return authentication.observations.some(
    (observation) =>
      observation.sourceHeader !== "arc-authentication-results" &&
      observation.resultClass === "registered",
  );
}

function headerEvaluatorDomains(headers: Partial<BoundedInboundHeaders>): readonly string[] {
  const values = [
    ...(headers.authenticationResults ?? []),
    ...(headers.receivedSpf ?? []),
    ...(headers.arcAuthenticationResults ?? []),
  ];
  const domains: string[] = [];
  for (const value of values.slice(0, 48)) {
    const first = /^[ \t]*([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)[ \t]*;/iu.exec(value)?.[1];
    if (first !== undefined) domains.push(first);
    const receiver = /\breceiver\s*=\s*([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)/iu.exec(value)?.[1];
    if (receiver !== undefined) domains.push(receiver);
  }
  return domains;
}

function looksLikeGatewayHost(value: string): boolean {
  return /(?:^|[.-])(gateway|filter|relay|secure|protection|inbound|mailguard)(?:[.-]|$)/u.test(
    value,
  );
}

function sameOrSubdomain(value: string, parent: string): boolean {
  return value === parent || value.endsWith(`.${parent}`);
}

function boundedDomains(values: readonly string[]): readonly string[] {
  return Object.freeze(
    [
      ...new Set(values.map(normalizedDomain).filter((value): value is string => value !== null)),
    ].slice(0, MAX_DOMAINS),
  );
}

function normalizedDomain(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  return normalized.includes(".") && normalized.length <= 253 && DOMAIN_PATTERN.test(normalized)
    ? normalized
    : null;
}

function isExpectedHeader(value: unknown): value is InboundExpectedHeaderName {
  return (
    value === "authentication-results" ||
    value === "received-spf" ||
    value === "arc-authentication-results" ||
    value === "arc-seal"
  );
}

function assessabilityFromRow(row: unknown, tenantId: string): InboundAssessabilityState {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("inbound assessability row is invalid");
  }
  const record = row as Record<string, unknown>;
  if (record.tenant_id !== tenantId)
    throw new Error("inbound assessability crossed tenant boundary");
  const status = record.status;
  if (status !== "assessable" && status !== "not-assessable" && status !== "unavailable") {
    throw new Error("inbound assessability status is invalid");
  }
  if (typeof record.assessed_at !== "string")
    throw new Error("inbound assessability timestamp is invalid");
  validTimestamp(record.assessed_at);
  const reason = record.reason === null ? null : reasonFromStoredValue(record.reason);
  const assessment =
    reason === null
      ? quality(
          status,
          null,
          "Inbound evidence quality was recorded without a reason.",
          Object.freeze({}),
        )
      : quality(status, reason, remediationFor(reason), Object.freeze({}));
  return Object.freeze({
    tenantId,
    status,
    assessedAt: record.assessed_at,
    reason: assessment.reason,
    remediation: assessment.remediation,
  });
}

function reasonFromStoredValue(value: unknown): InboundQualityReason {
  if (
    value === "gateway-in-path" ||
    value === "forwarded-re-evaluation" ||
    value === "missing-expected-headers" ||
    value === "wrapper-only-evidence" ||
    value === "receiving-route-unavailable" ||
    value === "multiple-receiving-channels" ||
    value === "unattributed-inbound-message" ||
    value === "mx-observation-unavailable" ||
    value === "no-evaluable-evidence"
  ) {
    return value;
  }
  throw new Error("inbound assessability reason is invalid");
}

function remediationFor(reason: InboundQualityReason): string {
  switch (reason) {
    case "gateway-in-path":
      return "Point the monitored domain's MX at the mailbox provider or configure the approved gateway to preserve original evaluation.";
    case "forwarded-re-evaluation":
      return "Assess the original receiving hop separately; downstream verdicts are excluded from posture and rates.";
    case "missing-expected-headers":
      return "Configure header preservation and repeat the bounded test before scoring inbound mail.";
    case "wrapper-only-evidence":
      return "Preserve and deliver the original message headers before relying on inbound verdicts.";
    case "receiving-route-unavailable":
      return "Configure the tenant's trusted receiving route before scoring inbound mail.";
    case "multiple-receiving-channels":
      return "Assess each explicit receiving route separately before scoring inbound mail.";
    case "unattributed-inbound-message":
      return "Use a trusted receiving channel before scoring inbound evidence.";
    case "mx-observation-unavailable":
      return "Retry DNS and evidence collection before scoring inbound mail.";
    case "no-evaluable-evidence":
      return "Retain a bounded receiver authentication result before scoring inbound mail.";
  }
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function validTimestamp(value: string): void {
  if (Number.isNaN(Date.parse(value)))
    throw new Error("inbound assessability timestamp is invalid");
}
