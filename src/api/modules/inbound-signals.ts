import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import {
  type InboundExtractionLossReadDependencies,
  readInboundExtractionLoss,
} from "../../features/inbound/extraction-loss";
import { INBOUND_EVIDENCE_COVERAGE, type InboundSignal } from "../../features/inbound/read-model";
import { loadInboundQuality, type InboundQuality } from "../../features/inbound/read-model-quality";
import {
  createD1InboundAssessabilityStore,
  type InboundAssessabilityState,
} from "../../features/inbound/verdict-quality";
import { authenticateAccessRequest } from "../../security/access";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/inbound/signals" },
];

const SIGNALS_PATH = "/api/v1/inbound/signals";
const MAX_SIGNAL_ROWS = 100;

export interface InboundSignalsRepository {
  readonly listSignals?: (tenantId: string, limit: number) => Promise<readonly InboundSignal[]>;
  /** Alias for a root composition that uses the shorter repository verb. */
  readonly list?: (tenantId: string, limit: number) => Promise<readonly InboundSignal[]>;
  readonly loadAssessability?: (tenantId: string) => Promise<InboundAssessabilityState | null>;
  readonly getAssessability?: (tenantId: string) => Promise<InboundAssessabilityState | null>;
  readonly loadQuality?: (tenantId: string) => Promise<InboundQuality>;
  /** Optional writer used by the processor wiring; this route never writes. */
  readonly saveSignal?: (
    tenantId: string,
    signal: InboundSignal,
    dedupeKey?: string,
  ) => Promise<void>;
}

export interface InboundSignalsHandlerDependencies {
  readonly inboundSignals?: InboundSignalsRepository;
}

export async function handle(
  request: Request,
  baseContext: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== SIGNALS_PATH) return null;

  const context = baseContext as ApiHandlerDependencies &
    InboundSignalsHandlerDependencies &
    InboundExtractionLossReadDependencies;
  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET" });
  }
  if (hasRequestBody(request) || [...url.searchParams].length > 0) return invalidRequest();

  const repository = context.inboundSignals;
  const listSignals = repository?.listSignals ?? repository?.list;
  const loadAssessability = repository?.loadAssessability ?? repository?.getAssessability;
  if (
    repository === undefined ||
    listSignals === undefined ||
    (repository.loadQuality === undefined && loadAssessability === undefined)
  ) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }

  try {
    const signals = await listSignals(context.tenantId, MAX_SIGNAL_ROWS);
    const quality =
      repository.loadQuality !== undefined
        ? await repository.loadQuality(context.tenantId)
        : await unavailableLegacySignalQuality(loadAssessability?.(context.tenantId));
    return apiSuccess({
      quality,
      signals: signals.slice(0, MAX_SIGNAL_ROWS).map(signalResponse),
      coverage: INBOUND_EVIDENCE_COVERAGE,
      extractionLoss: await readInboundExtractionLoss(context, context.tenantId),
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

export function createD1InboundSignalsRepository(
  database: TenantDatabase,
): InboundSignalsRepository {
  const assessability = createD1InboundAssessabilityStore(database);
  return {
    async listSignals(tenantId, limit) {
      const boundedLimit = boundedLimitValue(limit);
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, signal_id, kind, subject_correspondent_domain,
                evidence_json, observed_at, receiving_channel_id, quality_status
           FROM inbound_signal
          WHERE tenant_id = ?
          ORDER BY observed_at DESC, signal_id DESC
          LIMIT ?`,
        [boundedLimit],
      ).all();
      return Object.freeze(result.results.map((row) => signalFromRow(row, tenantId)));
    },
    async loadAssessability(tenantId) {
      return assessability.load(tenantId);
    },
    async loadQuality(tenantId) {
      return loadInboundQuality(database, tenantId);
    },
    async saveSignal(tenantId, signal, dedupeKey = signal.id) {
      const normalized = signalFromRow(
        {
          tenant_id: tenantId,
          signal_id: signal.id,
          kind: signal.kind,
          subject_correspondent_domain: signal.subjectCorrespondentDomain,
          evidence_json: JSON.stringify(signal.evidence),
          observed_at: signal.observedAt,
        },
        tenantId,
      );
      const evidenceJson = JSON.stringify(normalized.evidence);
      if (new TextEncoder().encode(evidenceJson).byteLength > 16_384) {
        throw new Error("inbound-signal-evidence-too-large");
      }
      const boundedDedupeKey = boundedDedupe(dedupeKey);
      await prepareTenantScoped(
        database,
        tenantId,
        `INSERT INTO inbound_signal (
            tenant_id, signal_id, kind, subject_correspondent_domain,
            evidence_json, observed_at, dedupe_key
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`,
        [
          normalized.id,
          normalized.kind,
          normalized.subjectCorrespondentDomain,
          evidenceJson,
          normalized.observedAt,
          boundedDedupeKey,
        ],
      ).run();
    },
  };
}

async function unavailableLegacySignalQuality(
  legacy: Promise<InboundAssessabilityState | null> | undefined,
): Promise<InboundQuality> {
  await legacy;
  // The compatibility singleton cannot establish channel ownership or observation counts.
  // Zero here means none can be verified from this repository, not that none were received.
  return Object.freeze({
    status: "unavailable",
    channels: Object.freeze([]),
    eligiblePass: 0,
    eligibleFail: 0,
    excludedCount: 0,
    eligibleObservationRate: null,
    tenantScore: null,
  });
}

export function inboundQualityResponse(state: InboundAssessabilityState | null) {
  const status = state?.status ?? "unavailable";
  const reason = state?.reason ?? "mx-observation-unavailable";
  const remediation =
    state?.remediation ??
    "Inbound evidence quality has not been established. No verdict-derived score or rate is available.";
  const excluded = status !== "assessable";
  return Object.freeze({
    status,
    qualityState: status,
    assessedAt: state?.assessedAt ?? null,
    reason,
    remediation,
    exclusion: Object.freeze({
      fromScores: excluded,
      fromRates: excluded,
      visible: true as const,
    }),
  });
}

function signalResponse(signal: InboundSignal): InboundSignal {
  return Object.freeze({
    id: boundedText(signal.id, 512),
    kind: signal.kind,
    subjectCorrespondentDomain: requiredDomain(signal.subjectCorrespondentDomain),
    evidence: boundedEvidence(signal.evidence),
    observedAt: requiredTimestamp(signal.observedAt),
    receivingChannelId: channelId(signal.receivingChannelId),
    qualityState:
      channelId(signal.receivingChannelId) === null
        ? "unavailable"
        : qualityState(signal.qualityState),
  });
}

function signalFromRow(row: unknown, tenantId: string): InboundSignal {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("inbound signal row is invalid");
  }
  const record = row as Record<string, unknown>;
  if (record.tenant_id !== tenantId) throw new Error("inbound signal crossed tenant boundary");
  const kind = record.kind;
  if (
    kind !== "self-spoof" &&
    kind !== "lookalike" &&
    kind !== "reply-to-mismatch" &&
    kind !== "first-contact-surge" &&
    kind !== "newly-registered" &&
    kind !== "not-assessable"
  ) {
    throw new Error("inbound signal kind is invalid");
  }
  const evidence = parseEvidence(record.evidence_json);
  return Object.freeze({
    id: boundedText(record.signal_id, 512),
    kind,
    subjectCorrespondentDomain: requiredDomain(record.subject_correspondent_domain),
    evidence,
    observedAt: requiredTimestamp(record.observed_at),
    receivingChannelId: channelId(record.receiving_channel_id),
    qualityState:
      channelId(record.receiving_channel_id) === null
        ? "unavailable"
        : qualityState(record.quality_status),
  });
}

function channelId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !/^[0-9a-f]{32}$/u.test(value))
    throw new Error("inbound signal channel invalid");
  return value;
}

function qualityState(value: unknown): "assessable" | "not-assessable" | "unavailable" {
  return value === "assessable" || value === "not-assessable" ? value : "unavailable";
}

function parseEvidence(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "string" || new TextEncoder().encode(value).byteLength > 16_384) {
    throw new Error("inbound signal evidence is invalid");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("inbound signal evidence is invalid");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("inbound signal evidence is invalid");
  }
  return boundedEvidence(parsed as Record<string, unknown>);
}

function boundedEvidence(
  value: Record<string, unknown>,
  depth = 0,
): Readonly<Record<string, unknown>> {
  if (depth >= 4) return Object.freeze({});
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 24)) {
    if (isForbiddenEvidenceKey(key)) continue;
    result[boundedText(key, 96)] = boundedEvidenceValue(item, depth);
  }
  return Object.freeze(result);
}

function boundedEvidenceValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return value.slice(0, 253);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return Object.freeze(value.slice(0, 32).map((item) => boundedEvidenceValue(item, depth + 1)));
  }
  if (typeof value === "object")
    return boundedEvidence(value as Record<string, unknown>, depth + 1);
  return null;
}

function isForbiddenEvidenceKey(value: string): boolean {
  return /(?:body|subject|raw|local[-_]?part|message[-_]?content|r2[-_]?key)/iu.test(value);
}

function requiredDomain(value: unknown): string {
  const normalized =
    typeof value === "string" ? value.trim().toLowerCase().replace(/\.$/u, "") : "";
  if (
    normalized.length === 0 ||
    !normalized.includes(".") ||
    normalized.length > 253 ||
    normalized.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  ) {
    throw new Error("inbound signal domain is invalid");
  }
  return normalized;
}

function requiredTimestamp(value: unknown): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new Error("inbound signal timestamp is invalid");
  }
  return value;
}

function boundedText(value: unknown, maximum: number): string {
  if (typeof value !== "string" || value.trim() === "")
    throw new Error("inbound signal text is invalid");
  return value.slice(0, maximum);
}

function boundedDedupe(value: string): string {
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > 512)
    throw new Error("inbound signal dedupe key is invalid");
  return normalized;
}

function boundedLimitValue(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SIGNAL_ROWS) {
    throw new Error("inbound signal limit is invalid");
  }
  return value;
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Request input is invalid");
}
