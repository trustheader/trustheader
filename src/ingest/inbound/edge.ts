import { createD1InboundCaptureWindowStore } from "../../features/inbound/capture-window";
import {
  type InboundRecipientIdentity,
  isInboundCorrespondentDomain,
  parseInboundRecipient,
} from "./addressing";
import {
  admitInboundCopy,
  INBOUND_MESSAGE_MAX_BYTES,
  type InboundAdmissionConfigEnvironment,
  type InboundAdmissionPolicy,
  inboundAdmissionCorrespondentKey,
} from "./admission";
import { buildInboundCaptureRequestDecision } from "./capture";
import { classifyInboundCopy, classifyInboundOuterDiscard } from "./classify";
import {
  type InboundDiscardCounterStep,
  type InboundDiscardMetricReason,
  recordInboundDiscardWithStep,
} from "./discard-counter";
import {
  createD1InboundExtractionCounter,
  recordInboundExtractionRejectionFailOpen,
} from "./extraction-counter";
import type { InboundExtractionCounterState } from "./extraction-counter-state";
import {
  type InboundExtractionDiagnostic,
  readInboundExtractionDiagnostic,
} from "./extraction-diagnostic";
import {
  extractInboundHeaders,
  takeExtractedInboundMessageId,
  takeExtractedInboundSender,
  takeInboundCaptureStructureOutcome,
  takeInboundDiscardedBytes,
} from "./headers";
import { rememberInboundOriginal } from "./original-message";
import { classifyDisplayNameMismatch, inboundSenderHmac } from "./sender-evidence";
import {
  INBOUND_COPY_KIND,
  INBOUND_NOT_ASSESSABLE_KIND,
  type InboundAuthenticationEvidencePolicy,
  type InboundCopyMessage,
  type InboundQueueMessage,
} from "./types";

export interface InboundEdgeEmail {
  readonly from?: string;
  readonly to: string;
  /** Top-level headers supplied by the email runtime. */
  readonly headers?: Pick<Headers, "get">;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  readonly setReject?: (reason: string) => void;
}

export interface InboundEdgeEnvironment extends InboundAdmissionConfigEnvironment {
  readonly DB?: D1Database;
  readonly INGEST_QUEUE: { send(message: InboundQueueMessage): Promise<unknown> };
  readonly INBOUND_EXTRACTION_COUNTER?: DurableObjectNamespace<InboundExtractionCounterState>;
  /** Stateful tenant reservation; absent means inbound analysis remains closed. */
  readonly INBOUND_ADMISSION_POLICY?: InboundAdmissionPolicy;
  readonly INBOUND_ANALYSIS_ENABLED?: string;
  readonly REPORTING_DOMAIN: string;
  readonly TELEMETRY_SUBJECT_KEY_SECRET?: string;
  readonly TELEMETRY_SUBJECT_KEY_SECRET_STORE?: Pick<SecretsStoreSecret, "get">;
}

export async function handleInboundCopyAtEdge(input: {
  readonly message: InboundEdgeEmail;
  readonly env: InboundEdgeEnvironment;
  readonly receivedAt: string;
  readonly receiptId?: () => string;
  readonly context?: Pick<ExecutionContext, "waitUntil">;
}): Promise<boolean> {
  const identity = parseInboundRecipient(input.message.to);
  if (identity === null) return false;

  if (!sameReportingDomain(identity, input.env.REPORTING_DOMAIN)) {
    await rejectAndDiscard(input.message, "inbound recipient is outside the reporting domain");
    return true;
  }
  if (input.env.INBOUND_ANALYSIS_ENABLED?.trim().toLowerCase() !== "true") {
    await rejectAndDiscard(input.message, "inbound analysis is disabled");
    return true;
  }
  if (input.env.DB === undefined) {
    await rejectAndDiscard(input.message, "inbound analysis storage is unavailable");
    return true;
  }

  const database = input.env.DB;
  const resolution = await resolveInboundChannel(database, identity.token);
  if (resolution.status !== "resolved") {
    await rejectAndDiscard(input.message, `inbound recipient is ${resolution.status}`);
    return true;
  }

  if (
    !Number.isSafeInteger(input.message.rawSize) ||
    input.message.rawSize < 0 ||
    input.message.rawSize > INBOUND_MESSAGE_MAX_BYTES
  ) {
    await rejectAndDiscard(input.message, "inbound admission rejected: invalid-size");
    return true;
  }

  const outerDiscard = classifyInboundOuterDiscard(input.message.headers?.get("content-type"));
  if (outerDiscard !== null) {
    // Accept and discard: an SMTP rejection can itself generate another bounce.
    // Do not let a slow or failed stream cancellation change that outcome.
    void input.message.raw.cancel().catch(() => undefined);
    // Count via the existing structured rejection log. The D1 extraction
    // buckets have a schema-enforced reason set that does not include this discard.
    console.log(JSON.stringify({ event: "inbound-extraction-rejection", reason: outerDiscard }));
    return true;
  }

  const captureMode = await loadCaptureMode(
    database,
    resolution.tenantId,
    new Date(input.receivedAt),
  );

  let extracted: Awaited<ReturnType<typeof extractInboundHeaders>>;
  let extractionDurationMs: number;
  let tenantDomains: Set<string>;
  try {
    [{ extracted, extractionDurationMs }, tenantDomains] = await Promise.all([
      (async () => {
        const startedAt = performance.now();
        const result = await extractInboundHeaders(input.message.raw, undefined, {
          captureStructure: captureMode !== null,
        });
        return {
          extracted: result,
          extractionDurationMs: Math.max(
            0,
            Math.round((performance.now() - startedAt) * 100) / 100,
          ),
        };
      })(),
      loadTenantDomains(database, resolution.tenantId),
    ]);
  } catch (error) {
    const diagnostic = readInboundExtractionDiagnostic(error);
    if (diagnostic !== null) {
      const discardedBytes =
        error !== null && typeof error === "object" ? takeInboundDiscardedBytes(error) : 0;
      emitInboundExtractionDiagnostic(diagnostic);
      await observeCounters(input.context, async () => {
        await recordDiscardVolume(
          input.env,
          database,
          resolution.tenantId,
          diagnostic.reason,
          discardedBytes,
        );
        const outcome = await recordExtractionRejection(
          input.env,
          database,
          resolution.tenantId,
          diagnostic,
        );
        if (outcome === "failed") {
          console.error(JSON.stringify({ event: "inbound-extraction-counter-failure", outcome }));
        } else if (outcome === "timed-out") {
          console.warn(JSON.stringify({ event: "inbound-extraction-counter-failure", outcome }));
        }
      });
      if (!isRetryableExtractionDiagnostic(diagnostic)) {
        // Deterministic structural or size rejections refuse permanently via SMTP
        // rather than throwing an unhandled Worker exception that causes MTA retry loops.
        if (input.message.setReject === undefined) {
          throw new Error("Email runtime did not provide setReject()");
        }
        input.message.setReject(`inbound extraction rejected: ${diagnostic.reason}`);
        return true;
      }
    }
    // Preserve time-based extraction failures and unexpected backend errors so transient failures retry.
    throw error;
  }
  const discardedBytes = takeInboundDiscardedBytes(extracted);
  await observeCounters(input.context, () =>
    recordDiscardVolume(input.env, database, resolution.tenantId, "extracted", discardedBytes),
  );
  const headerSender = takeExtractedInboundSender(extracted);
  const classified = classifyInboundCopy(
    extracted,
    tenantDomains,
    new Set([identity.reportingDomain]),
  );
  const captureOutcome = takeInboundCaptureStructureOutcome(extracted);
  const correspondentKey =
    classified.evidence.senderDomain === null ||
    !isInboundCorrespondentDomain(classified.evidence.senderDomain.toLowerCase())
      ? undefined
      : await admissionDomainKey(resolution.tenantId, classified.evidence.senderDomain, input.env);
  const admission = await admitInboundCopy({
    enabled: true,
    tenantId: resolution.tenantId,
    ...(correspondentKey === undefined ? {} : { correspondentKey }),
    rawSize: input.message.rawSize,
    receivedAt: input.receivedAt,
    config: input.env,
    ...(input.env.INBOUND_ADMISSION_POLICY === undefined
      ? {}
      : { policy: input.env.INBOUND_ADMISSION_POLICY }),
  });
  console.log(
    JSON.stringify({
      event: "inbound-admission-outcome",
      admitted: admission.admitted,
      dailyBudget: admission.dailyBudget,
      extractionDurationMs,
      discardedBytes,
      ...(admission.admitted
        ? {}
        : {
            reason: admission.reason,
            bound: admission.bound,
            consumingCorrespondentKey: admission.consumingCorrespondentKey,
          }),
    }),
  );
  if (!admission.admitted) {
    // The stream has already been consumed by the bounded extractor. Deliberate
    // SMTP back-pressure must not leak the pseudonymous consuming identity.
    if (input.message.setReject === undefined)
      throw new Error("Email runtime did not provide setReject()");
    input.message.setReject("inbound analysis capacity unavailable");
    return true;
  }
  if (classified.classification === "outbound-copy") {
    return true;
  }
  const receiptId = input.receiptId?.() ?? crypto.randomUUID();
  if (classified.classification === "ordinary-mail" || classified.evidence.senderDomain === null) {
    await input.env.INGEST_QUEUE.send({
      kind: INBOUND_NOT_ASSESSABLE_KIND,
      tenantId: resolution.tenantId,
      receivingChannelId: resolution.channelId,
      receiptId,
      receivedAt: input.receivedAt,
      reason: "no-evaluable-evidence",
    });
    return true;
  }
  const captureDecision = buildInboundCaptureRequestDecision(
    captureMode,
    extracted.structure,
    classified.classification,
  );
  const capture = captureDecision.request;
  const outcome =
    captureMode === null
      ? "capture-not-requested"
      : capture === undefined && captureOutcome === "header-name-cardinality-exceeded"
        ? captureOutcome
        : captureDecision.outcome;
  // An operator must be able to distinguish a qualifying copy from route
  // silence without enabling temporary structure capture.
  console.log(
    JSON.stringify({
      event: "inbound-capture-edge-outcome",
      outcome,
      classification: classified.classification,
    }),
  );
  const envelopeSender = input.message.from?.trim();
  const senderHmacs =
    headerSender === null || envelopeSender === undefined || envelopeSender === ""
      ? undefined
      : await pairedSenderHmacs(envelopeSender, headerSender.address, input.env);

  const queuedMessage: InboundCopyMessage = {
    kind: INBOUND_COPY_KIND,
    receiptId,
    tenantId: resolution.tenantId,
    correspondent: {
      senderDomain: classified.evidence.senderDomain,
      ...(senderHmacs === undefined ? {} : senderHmacs),
    },
    receivingChannelId: resolution.channelId,
    displayNameMismatch: classifyDisplayNameMismatch(headerSender),
    receivedAt: input.receivedAt,
    classification: classified.classification,
    headers: classified.evidence,
    authenticationEvidencePolicy: authenticationEvidencePolicyFor(classified.classification),
    ...(capture === undefined ? {} : { capture }),
    verdictProvenance: classified.verdictProvenance,
  };
  // The hint must be visible before the existing receipt can reach the consumer.
  await rememberInboundOriginal(
    database,
    queuedMessage,
    takeExtractedInboundMessageId(extracted),
    () => inboundSenderHmacSecret(input.env),
  );
  await input.env.INGEST_QUEUE.send(queuedMessage);
  return true;
}

/** Bound optional telemetry independently of extraction/admission. The fallback
 * keeps direct callers without a Worker context fail-open and bounded too. */
async function observeCounters(
  context: Pick<ExecutionContext, "waitUntil"> | undefined,
  record: () => Promise<void>,
): Promise<void> {
  const observation = record().catch(() => {
    // Telemetry must never replace extraction errors or change admission output.
  });
  if (context === undefined) await observation;
  else context.waitUntil(observation);
}

const DISCARD_COUNTER_FAILURE_LOG_COOLDOWN_MS = 60_000;
// Closed key set: outcome ("failed" | "timed-out") x step ("validation" | "reservation" | "d1-upsert").
const discardCounterFailureLogState = new Map<
  string,
  { lastLoggedAt: number; suppressed: number }
>();

function logDiscardCounterFailure(
  outcome: "failed" | "timed-out",
  step: InboundDiscardCounterStep,
): void {
  const key = `${outcome}:${step}`;
  const now = Date.now();
  const state = discardCounterFailureLogState.get(key);
  if (
    state !== undefined &&
    now >= state.lastLoggedAt &&
    now - state.lastLoggedAt < DISCARD_COUNTER_FAILURE_LOG_COOLDOWN_MS
  ) {
    state.suppressed += 1;
    return;
  }
  const suppressed = state !== undefined && now >= state.lastLoggedAt ? state.suppressed : 0;
  discardCounterFailureLogState.set(key, { lastLoggedAt: now, suppressed: 0 });
  // Optional fail-open telemetry logs at warning level so a D1 or DO outage
  // cannot flood error logs while still attributing which step failed.
  console.warn(
    JSON.stringify({
      event: "inbound-discard-counter-failure",
      outcome,
      step,
      ...(suppressed > 0 ? { suppressed } : {}),
    }),
  );
}

async function recordDiscardVolume(
  env: InboundEdgeEnvironment,
  database: D1Database,
  tenantId: string,
  reason: InboundDiscardMetricReason,
  discardedBytes: number,
): Promise<void> {
  if (discardedBytes === 0 || env.INBOUND_EXTRACTION_COUNTER === undefined) return;
  try {
    const observation = await recordInboundDiscardWithStep({
      database,
      state: env.INBOUND_EXTRACTION_COUNTER.getByName(tenantId),
      tenantId,
      reason,
      discardedBytes,
    });
    if (observation.outcome === "failed" || observation.outcome === "timed-out") {
      logDiscardCounterFailure(observation.outcome, observation.step);
    }
  } catch {
    // Optional binding lookup cannot change extraction, admission, or queue output.
  }
}

function isRetryableExtractionDiagnostic(diagnostic: InboundExtractionDiagnostic): boolean {
  return (
    diagnostic.discardSubReason === "read-timeout" ||
    diagnostic.discardSubReason === "deadline-exceeded"
  );
}

function emitInboundExtractionDiagnostic(diagnostic: InboundExtractionDiagnostic): void {
  console.log(
    JSON.stringify({
      event: "inbound-extraction-rejection",
      reason: diagnostic.reason,
      discardSubReason: diagnostic.discardSubReason,
      partOrdinal: diagnostic.partOrdinal,
      contentTypeClass: diagnostic.contentTypeClass,
      sizeBucket: diagnostic.sizeBucket,
      wrapperClassification: diagnostic.wrapperClassification,
      totalPartCount: diagnostic.totalPartCount,
      nestingDepth: diagnostic.nestingDepth,
    }),
  );
}

async function recordExtractionRejection(
  env: InboundEdgeEnvironment,
  database: D1Database,
  tenantId: string,
  diagnostic: InboundExtractionDiagnostic,
) {
  const namespace = env.INBOUND_EXTRACTION_COUNTER;
  if (namespace === undefined) return "unconfigured" as const;
  try {
    const state = namespace.getByName(tenantId);
    return await recordInboundExtractionRejectionFailOpen({
      counter: createD1InboundExtractionCounter({ database, state }),
      tenantId,
      reason: diagnostic.reason,
    });
  } catch {
    // Binding lookup and validation are optional telemetry work. Do not expose
    // a backend error or replace the extraction rejection.
    return "failed" as const;
  }
}

async function loadCaptureMode(
  database: D1Database,
  tenantId: string,
  now: Date,
): Promise<{ readonly expiresAt: string } | null> {
  try {
    const window = await createD1InboundCaptureWindowStore(database).active(tenantId, now);
    return window === null ? null : { expiresAt: window.expiresAt };
  } catch {
    // Capture is optional evidence. A failed lookup must never reject or drop
    // normal inbound analysis, and no cached value can widen its scope.
    console.error(JSON.stringify({ event: "inbound-capture-window-unavailable" }));
    return null;
  }
}

async function admissionDomainKey(
  tenantId: string,
  domain: string,
  env: InboundEdgeEnvironment,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(await inboundSenderHmacSecret(env)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(JSON.stringify(["inbound-admission-v1", tenantId, domain.toLowerCase()])),
  );
  return inboundAdmissionCorrespondentKey(
    [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
  );
}

async function pairedSenderHmacs(
  envelopeSender: string,
  headerFrom: string,
  env: InboundEdgeEnvironment,
): Promise<{ readonly envelopeSenderHmac: string; readonly headerFromHmac: string }> {
  const hmacSecret = await inboundSenderHmacSecret(env);
  const [envelopeSenderHmac, headerFromHmac] = await Promise.all([
    inboundSenderHmac(envelopeSender, hmacSecret),
    inboundSenderHmac(headerFrom, hmacSecret),
  ]);
  return { envelopeSenderHmac, headerFromHmac };
}

async function inboundSenderHmacSecret(env: InboundEdgeEnvironment): Promise<string> {
  const value = await (env.TELEMETRY_SUBJECT_KEY_SECRET_STORE?.get() ??
    env.TELEMETRY_SUBJECT_KEY_SECRET);
  if (value === undefined || value.length === 0) {
    throw new Error("inbound-sender-hmac-key-unavailable");
  }
  return value;
}

async function rejectAndDiscard(message: InboundEdgeEmail, reason: string): Promise<void> {
  await message.raw.cancel(reason);
  if (message.setReject === undefined) throw new Error("Email runtime did not provide setReject()");
  message.setReject(reason);
}

async function loadTenantDomains(database: D1Database, tenantId: string): Promise<Set<string>> {
  const result = await database
    .prepare("SELECT domain FROM monitored_domain WHERE tenant_id = ? AND is_active = 1")
    .bind(tenantId)
    .all<{ domain: string }>();
  return new Set(
    result.results
      .map((row) => row.domain.trim().toLowerCase().replace(/\.$/, ""))
      .filter((domain) => domain !== ""),
  );
}

type InboundChannelResolution =
  | {
      readonly status: "resolved";
      readonly tenantId: string;
      readonly channelId: string;
      readonly providerPath: "microsoft-365" | "google-workspace";
    }
  | { readonly status: "unknown" | "inactive" | "ambiguous" | "unavailable" };

async function resolveInboundChannel(
  database: D1Database,
  addressToken: string,
): Promise<InboundChannelResolution> {
  const result = await database
    .prepare(
      `SELECT tenant_id, channel_id, opt_in_state, provider_path
       FROM inbound_channel_v2
       WHERE address_token = ?
       LIMIT 2`,
    )
    .bind(addressToken)
    .all<{ tenant_id: string; channel_id: string; opt_in_state: string; provider_path: string }>();
  const rows = result.results;
  if (rows.length === 0) return { status: "unknown" };
  if (rows.length !== 1) return { status: "ambiguous" };
  const row = rows[0];
  if (
    row === undefined ||
    row.opt_in_state !== "enabled" ||
    row.tenant_id.trim() === "" ||
    typeof row.channel_id !== "string" ||
    !/^[0-9a-f]{32}$/u.test(row.channel_id) ||
    (row.provider_path !== "microsoft-365" && row.provider_path !== "google-workspace")
  ) {
    return { status: "inactive" };
  }
  return {
    status: "resolved",
    tenantId: row.tenant_id,
    channelId: row.channel_id,
    providerPath: row.provider_path,
  };
}

function authenticationEvidencePolicyFor(
  classification: "journal-wrapper" | "dual-delivery",
): InboundAuthenticationEvidencePolicy {
  // ARC remains unverified-channel evidence under either syntax policy. The
  // recognised envelope shape selects only the parser's documented tolerance.
  return classification === "journal-wrapper" ? "rfc8617-arc-microsoft-365" : "rfc8617-arc";
}

function sameReportingDomain(identity: InboundRecipientIdentity, reportingDomain: string): boolean {
  return identity.reportingDomain === reportingDomain.trim().toLowerCase().replace(/\.$/, "");
}
