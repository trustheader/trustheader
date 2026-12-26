import { createD1ProbeAddressStore } from "../features/probe/repository";
import {
  isDnsName,
  isRecipientWithinReportingDomain,
  isValidEnvelopeAddress,
  normalizeDomain,
  parseIngestRecipientIdentity,
  parseRecipientEnvelopeAddress,
} from "../ingest/addressing";
import { PreQueueDurableInbox } from "../ingest/durable-inbox/object";
import { FIXED_PRE_QUEUE_DURABLE_INBOX_ID } from "../ingest/durable-inbox/state-machine";
import type { InboundAdmissionPolicy } from "../ingest/inbound/admission";
import { InboundAdmissionState as InboundAdmissionStateBase } from "../ingest/inbound/admission-state";
import { handleInboundCopyAtEdge } from "../ingest/inbound/edge";
import { InboundExtractionCounterState } from "../ingest/inbound/extraction-counter-state";
import type { InboundCopyMessage, InboundNotAssessableMessage } from "../ingest/inbound/types";
import { handleProbeAtIngest } from "../ingest/probe";
import { decideSmtpAdmission, type SmtpAdmissionLimiter } from "../ingest/smtp-admission";
import {
  createIngestTelemetry,
  INGEST_SPANS,
  type OtlpExportEnvironment,
  observeDirectOtlp,
  type WorkerTracing,
} from "../observability";
import { resolveStoreFirstSecret, type SecretStoreBinding } from "../security/access";
import { correlationFromR2Key, createLogger, createOperationContext } from "../shared/logging";
import type { IngestMessage } from "../shared/types";
import {
  type ArchiveBucket,
  type ArchiveKeyInput,
  archiveRaw,
  createArchiveKeyGenerator,
  type FixedLengthStreamFactory,
} from "../storage/archive";

export type { IngestMessage, ReportType } from "../shared/types";
export class InboundAdmissionState extends InboundAdmissionStateBase {}

interface IngestEmail {
  from: string;
  to: string;
  headers: Headers;
  raw: ReadableStream<Uint8Array>;
  rawSize: number;
  setReject?: (reason: string) => void;
  forward?: (recipient: string) => Promise<unknown>;
}

interface IngestEnvironment extends OtlpExportEnvironment {
  ARCHIVE: ArchiveBucket;
  DB?: D1Database;
  INGEST_QUEUE: {
    send(
      message: IngestMessage | InboundCopyMessage | InboundNotAssessableMessage,
    ): Promise<unknown>;
  };
  INGEST_RATE_LIMITER?: SmtpAdmissionLimiter;
  INBOUND_ADMISSION_STATE?: DurableObjectNamespace;
  INBOUND_EXTRACTION_COUNTER?: DurableObjectNamespace<InboundExtractionCounterState>;
  DURABLE_INBOX?: DurableObjectNamespace<PreQueueDurableInbox>;
  DURABLE_INBOX_ENABLED?: string;
  INGEST_RECIPIENT_WINDOW_LIMIT?: string;
  INBOUND_ANALYSIS_ENABLED?: string;
  PROBE_ENABLED?: string;
  REPORTING_DOMAIN?: string;
  OUT_OF_SCOPE_MAIL_DISPOSITION?: string;
  OUT_OF_SCOPE_MAIL_FORWARD_TO?: string;
  OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE?: SecretStoreBinding;
  DEFAULT_TENANT_ID: string;
  TELEMETRY_SERVICE_NAME?: string;
  TELEMETRY_SUBJECT_KEY_SECRET?: string;
  TELEMETRY_SUBJECT_KEY_SECRET_STORE?: Pick<SecretsStoreSecret, "get">;
}

export interface IngestHandlerOptions {
  now?: () => Date;
  keyGenerator?: (input: ArchiveKeyInput) => string;
  fixedLengthStreamFactory?: FixedLengthStreamFactory;
  logger?: ReturnType<typeof createLogger>;
  durableInbox?: (environment: IngestEnvironment) => DurableInboxAdmissionClient | undefined;
}

export interface DurableInboxAdmissionClient {
  reserve(input: {
    readonly r2Key: string;
    readonly rawBytes: number;
    readonly lookup: NonNullable<IngestMessage["recipientIdentity"]>;
  }): Promise<
    | { readonly status: "reserved"; readonly r2Key: string }
    | {
        readonly status: "shed";
        readonly reason: "byte-capacity" | "object-capacity" | "active-identity-capacity";
        readonly metric: string;
        readonly alertInput: { readonly condition: string; readonly reason: string };
      }
    | { readonly status: "blocked" | "conflict"; readonly r2Key: string }
  >;
  commitArchive(r2Key: string): Promise<{ readonly status: string; readonly r2Key?: string }>;
  cancelReservation(r2Key: string): Promise<unknown>;
}

const defaultLogger = createLogger("ingest");

async function telemetrySubjectKeySecret(env: IngestEnvironment): Promise<string | undefined> {
  try {
    return await (env.TELEMETRY_SUBJECT_KEY_SECRET_STORE?.get() ??
      env.TELEMETRY_SUBJECT_KEY_SECRET);
  } catch {
    // Telemetry is enrichment: a Store outage must not lose an email from the
    // non-replayable handler. Omit the keyed dimensions until it recovers.
    return undefined;
  }
}

export function createIngestHandler({
  now = () => new Date(),
  keyGenerator,
  fixedLengthStreamFactory,
  logger = defaultLogger,
  durableInbox: durableInboxFor = configuredDurableInbox,
}: IngestHandlerOptions = {}) {
  const resolvedKeyGenerator = keyGenerator ?? createArchiveKeyGenerator();

  return {
    async email(
      message: IngestEmail,
      env: IngestEnvironment,
      executionContext?: {
        readonly tracing?: WorkerTracing;
        readonly waitUntil?: ExecutionContext["waitUntil"];
      },
    ): Promise<void> {
      const edgeContext = createOperationContext();
      const telemetry = createIngestTelemetry({
        ...(env.TELEMETRY_SERVICE_NAME === undefined
          ? {}
          : { serviceName: env.TELEMETRY_SERVICE_NAME }),
        ...(executionContext?.tracing === undefined ? {} : { tracing: executionContext.tracing }),
        subjectKeySecret: () => telemetrySubjectKeySecret(env),
      });
      const receivedAt = now().toISOString();
      const reportingDomain = env.REPORTING_DOMAIN;
      if (reportingDomain === undefined || reportingDomain.trim() === "") {
        const error = new Error("REPORTING_DOMAIN is required for email ingest");
        logger.error("operation-failed", edgeContext, error, {
          reportType: "unknown",
          outcome: "unavailable",
        });
        throw error;
      }

      // Keep the published dmarc mailbox alongside the reports alias.
      // The consumer resolves active directory membership after archive.
      const recipient = parseRecipientEnvelopeAddress(message.to);
      const perZone =
        (recipient?.localPart === "reports" || recipient?.localPart === "dmarc") &&
        recipient.domain.includes(".") &&
        isDnsName(normalizeDomain(reportingDomain));
      if (!perZone && !isRecipientWithinReportingDomain(message.to, reportingDomain)) {
        try {
          const disposition = resolveOutOfScopeDisposition(env.OUT_OF_SCOPE_MAIL_DISPOSITION);
          logger.info("request-received", edgeContext, {
            reportType: "unknown",
            outcome: "rejected",
            itemCount: 1,
          });
          logger.warn("request-rejected", edgeContext, {
            reportType: "unknown",
            outcome: "rejected",
            itemCount: 1,
            mailDisposition: disposition,
          });
          if (disposition === "drop") return;
          if (disposition === "reject") {
            if (message.setReject === undefined) {
              throw new Error("Email runtime did not provide setReject()");
            }
            message.setReject("recipient is outside the reporting domain");
            return;
          }

          let fallback: string | undefined;
          try {
            fallback = (
              await resolveStoreFirstSecret(
                env.OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE,
                env.OUT_OF_SCOPE_MAIL_FORWARD_TO,
              )
            )?.trim();
          } catch (error) {
            throw new Error(
              "OUT_OF_SCOPE_MAIL_FORWARD_TO must be a valid envelope recipient when forwarding out-of-scope mail",
              { cause: error },
            );
          }
          if (fallback === undefined || fallback === "" || !isValidEnvelopeAddress(fallback)) {
            throw new Error(
              "OUT_OF_SCOPE_MAIL_FORWARD_TO must be a valid envelope recipient when forwarding out-of-scope mail",
            );
          }
          if (message.forward === undefined) {
            throw new Error("Email runtime did not provide forward()");
          }
          await message.forward(fallback);
          return;
        } catch (error) {
          logger.error("operation-failed", edgeContext, error, {
            reportType: "unknown",
            outcome: "unavailable",
          });
          throw error;
        }
      }

      const limiter = env.INGEST_RATE_LIMITER;
      const maximum = Number(env.INGEST_RECIPIENT_WINDOW_LIMIT);
      if (limiter === undefined) {
        const error = new Error("INGEST_RATE_LIMITER is required for email ingest");
        logger.error("operation-failed", edgeContext, error, {
          reportType: "unknown",
          outcome: "unavailable",
        });
        throw error;
      }

      let admission: Awaited<ReturnType<typeof decideSmtpAdmission>>;
      try {
        admission = await decideSmtpAdmission({
          recipient: message.to,
          sender: message.from,
          maximum,
          limiter,
        });
      } catch (error) {
        logger.error("operation-failed", edgeContext, error, {
          reportType: "unknown",
          outcome: "unavailable",
        });
        throw error;
      }
      if (admission.disposition === "reject") {
        logger.warn("smtp-admission-exhausted", edgeContext, { outcome: "rejected" });
        logger.info("request-received", edgeContext, {
          reportType: "unknown",
          outcome: "rejected",
          itemCount: admission.attempted,
        });
        logger.warn("request-rejected", edgeContext, {
          reportType: "unknown",
          outcome: "rejected",
          itemCount: admission.attempted,
        });
        try {
          await telemetry.record("received", {
            correlationId: edgeContext.correlationId,
            reportType: "unknown",
            stage: "email",
            outcome: "failed",
            worker: "ingest",
          });
        } catch {
          // Admission remains fail-closed when telemetry is unavailable.
        }
        if (message.setReject === undefined) {
          throw new Error("Email runtime did not provide setReject()");
        }
        message.setReject("recipient admission budget exceeded");
        return;
      }

      const admissionPolicy = inboundAdmissionPolicy(env);
      if (
        await handleInboundCopyAtEdge({
          message,
          env: {
            ...env,
            ...(admissionPolicy === undefined ? {} : { INBOUND_ADMISSION_POLICY: admissionPolicy }),
            REPORTING_DOMAIN: reportingDomain,
          },
          receivedAt,
          ...(executionContext?.waitUntil === undefined
            ? {}
            : { context: { waitUntil: (promise) => executionContext.waitUntil?.(promise) } }),
        })
      ) {
        return;
      }

      const recipientIdentity = parseIngestRecipientIdentity(message.to, reportingDomain);

      // Probe delivery is intentionally terminal at the email edge. It consumes
      // only bounded authentication headers and must never reach archive, queue,
      // report parsing, source intelligence, or analytics.
      if (
        await handleProbeAtIngest({
          message,
          reportingDomain,
          enabled: env.PROBE_ENABLED === "true",
          ...(env.DB === undefined ? {} : { store: createD1ProbeAddressStore(env.DB) }),
          now,
        })
      ) {
        return;
      }

      const plannedR2Key = resolvedKeyGenerator({
        reportType: "unknown",
        receivedAt,
        extension: "eml",
      });
      const durableInbox = durableInboxFor(env);
      if (durableInbox !== undefined) {
        if (recipientIdentity === null) {
          if (message.setReject === undefined) {
            throw new Error("Email runtime did not provide setReject()");
          }
          message.setReject("report recipient identity is invalid");
          return;
        }
        const reservation = await durableInbox.reserve({
          r2Key: plannedR2Key,
          rawBytes: message.rawSize,
          lookup: recipientIdentity,
        });
        if (reservation.status === "shed") {
          logger.warn("request-rejected", correlationFromR2Key(plannedR2Key), {
            reportType: "unknown",
            outcome: "rejected",
            itemCount: 1,
          });
          if (message.setReject === undefined) {
            throw new Error("Email runtime did not provide setReject()");
          }
          message.setReject("report inbox capacity exceeded");
          return;
        }
        if (reservation.status !== "reserved") {
          throw new Error(`durable inbox reservation returned ${reservation.status}`);
        }
      }
      const context = correlationFromR2Key(plannedR2Key);
      logger.info("request-received", context, {
        reportType: "unknown",
        outcome: "accepted",
        itemCount: 1,
      });
      try {
        await telemetry.received({
          correlationId: context.correlationId,
          reportType: "unknown",
          reporter: message.from,
          domain: message.to,
          worker: "ingest",
        });
      } catch {
        // Receipt and queueing remain available when telemetry is unavailable.
      }

      try {
        await telemetry.withSpan(
          INGEST_SPANS.emailReceipt,
          {
            correlationId: context.correlationId,
            reportType: "unknown",
            stage: "email",
            worker: "ingest",
          },
          async () => {
            let archived: Awaited<ReturnType<typeof archiveRaw>>;
            try {
              archived = await archiveRaw({
                bucket: env.ARCHIVE,
                raw: message.raw,
                reportType: "unknown",
                receivedAt,
                extension: "eml",
                envelopeFrom: message.from,
                envelopeTo: message.to,
                messageId: message.headers.get("message-id"),
                rawSize: message.rawSize,
                keyGenerator: () => plannedR2Key,
                ...(fixedLengthStreamFactory === undefined ? {} : { fixedLengthStreamFactory }),
              });
            } catch (error) {
              if (durableInbox !== undefined) {
                try {
                  await durableInbox.cancelReservation(plannedR2Key);
                } catch {
                  // The fixed inbox expires an uncommitted reservation. The
                  // archive failure remains the authoritative SMTP failure.
                }
              }
              throw error;
            }
            logger.info("archive-written", context, {
              reportType: "unknown",
              outcome: "accepted",
              itemCount: 1,
            });

            const ingestMessage: IngestMessage = {
              tenantId: env.DEFAULT_TENANT_ID,
              r2Key: archived.r2Key,
              reportTypeHint: "unknown",
              envelopeFrom: message.from,
              envelopeTo: message.to,
              messageId: message.headers.get("message-id"),
              receivedAt,
              rawSize: message.rawSize,
              sha256: archived.sha256,
              ingestOrigin: "smtp",
              ...(recipientIdentity === null ? {} : { recipientIdentity }),
            };

            await telemetry.withSpan(
              INGEST_SPANS.queuePublish,
              {
                correlationId: context.correlationId,
                reportType: "unknown",
                stage: "queue",
                reporter: message.from,
                domain: message.to,
                worker: "ingest",
              },
              async () => {
                if (durableInbox === undefined) {
                  await env.INGEST_QUEUE.send(ingestMessage);
                  return;
                }
                const committed = await durableInbox.commitArchive(archived.r2Key);
                if (committed.status === "shed") {
                  if (message.setReject === undefined) {
                    throw new Error("Email runtime did not provide setReject()");
                  }
                  message.setReject("report inbox authority capacity exceeded");
                  return;
                }
                if (committed.status === "authority-rejected") {
                  if (message.setReject === undefined) {
                    throw new Error("Email runtime did not provide setReject()");
                  }
                  message.setReject("report recipient is not active");
                  return;
                }
                if (committed.status === "authority-deferred") {
                  logger.warn("operation-failed", context, {
                    reportType: "unknown",
                    outcome: "unavailable",
                    dependency: "d1",
                  });
                  return;
                }
                if (committed.status !== "authorised") {
                  throw new Error(`durable inbox authority returned ${committed.status}`);
                }
              },
            );
            if (durableInbox === undefined) {
              logger.info("queue-enqueued", context, {
                reportType: "unknown",
                outcome: "accepted",
                itemCount: 1,
              });
            }
          },
        );
      } catch (error) {
        logger.error("operation-failed", context, error, {
          reportType: "unknown",
          outcome: "unavailable",
        });
        throw error;
      }
    },
  };
}

function configuredDurableInbox(env: IngestEnvironment): DurableInboxAdmissionClient | undefined {
  if (env.DURABLE_INBOX_ENABLED !== "true") return undefined;
  const namespace = env.DURABLE_INBOX;
  if (namespace === undefined) {
    throw new Error("DURABLE_INBOX binding is required when durable inbox is enabled");
  }
  return namespace.getByName(FIXED_PRE_QUEUE_DURABLE_INBOX_ID);
}

function inboundAdmissionPolicy(env: IngestEnvironment): InboundAdmissionPolicy | undefined {
  const namespace = env.INBOUND_ADMISSION_STATE;
  if (namespace === undefined) return undefined;
  return {
    reserve(input) {
      const stub = namespace.getByName(input.tenantId) as DurableObjectStub<InboundAdmissionState>;
      return stub.reserve(input);
    },
  };
}

type OutOfScopeMailDisposition = "reject" | "drop" | "forward";

function resolveOutOfScopeDisposition(value: string | undefined): OutOfScopeMailDisposition {
  const normalized = value?.trim().toLowerCase() ?? "reject";
  if (normalized === "reject" || normalized === "drop" || normalized === "forward") {
    return normalized;
  }
  throw new Error("OUT_OF_SCOPE_MAIL_DISPOSITION must be reject, drop, or forward");
}

const ingestHandler = createIngestHandler();
type GeneratedIngestEnvironment = Cloudflare.IngestEnv & { DURABLE_INBOX_ENABLED?: string };

function ingestEnvironmentFromGenerated(env: GeneratedIngestEnvironment): IngestEnvironment {
  return {
    ...env,
    DURABLE_INBOX: env.DURABLE_INBOX as DurableObjectNamespace<PreQueueDurableInbox>,
    INBOUND_EXTRACTION_COUNTER:
      env.INBOUND_EXTRACTION_COUNTER as DurableObjectNamespace<InboundExtractionCounterState>,
  };
}

export { InboundExtractionCounterState, PreQueueDurableInbox };

export default {
  email(message, env, context): Promise<void> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "ingest",
        operation: "email",
        correlationId: operation.correlationId,
        environment: env,
        context,
      },
      (tracedEnv) =>
        ingestHandler.email(message, ingestEnvironmentFromGenerated(tracedEnv), context),
    );
  },
} satisfies ExportedHandler<GeneratedIngestEnvironment>;
