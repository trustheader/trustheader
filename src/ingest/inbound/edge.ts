import { createD1IngestAddressDirectory } from "../addressing";
import { smtpRecipientBudgetKey, type SmtpAdmissionLimiter } from "../smtp-admission";
import { admitInboundCopy } from "./admission";
import { parseInboundRecipient, type InboundRecipientIdentity } from "./addressing";
import { classifyInboundCopy } from "./classify";
import { extractInboundHeaders } from "./headers";
import { INBOUND_COPY_KIND, type InboundCopyMessage } from "./types";

export interface InboundEdgeEmail {
  readonly to: string;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  readonly setReject?: (reason: string) => void;
}

export interface InboundEdgeEnvironment {
  readonly DB?: D1Database;
  readonly INGEST_QUEUE: { send(message: InboundCopyMessage): Promise<unknown> };
  readonly INGEST_RATE_LIMITER?: SmtpAdmissionLimiter;
  readonly INBOUND_ANALYSIS_ENABLED?: string;
  readonly REPORTING_DOMAIN: string;
}

export async function handleInboundCopyAtEdge(input: {
  readonly message: InboundEdgeEmail;
  readonly env: InboundEdgeEnvironment;
  readonly receivedAt: string;
  readonly receiptId?: () => string;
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
  const resolution = await createD1IngestAddressDirectory(database).resolve({
    kind: "central-token",
    reportToken: identity.token,
    recipientDomain: identity.reportingDomain,
  });
  if (resolution.status !== "resolved") {
    await rejectAndDiscard(input.message, `inbound recipient is ${resolution.status}`);
    return true;
  }

  const admission = await admitInboundCopy({
    enabled: true,
    tenantId: resolution.tenantId,
    rawSize: input.message.rawSize,
    receivedAt: input.receivedAt,
    ...(input.env.INGEST_RATE_LIMITER === undefined
      ? {}
      : {
          policy: {
            reserve: async () => {
              const result = await input.env.INGEST_RATE_LIMITER?.limit({
                key: await smtpRecipientBudgetKey(input.message.to),
              });
              return result?.success === true ? "admit" : "rate-limited";
            },
          },
        }),
  });
  if (!admission.admitted) {
    await rejectAndDiscard(input.message, `inbound admission rejected: ${admission.reason}`);
    return true;
  }

  const [extracted, tenantDomains] = await Promise.all([
    extractInboundHeaders(input.message.raw),
    loadTenantDomains(database, resolution.tenantId),
  ]);
  const classified = classifyInboundCopy(
    extracted,
    tenantDomains,
    new Set([identity.reportingDomain]),
  );
  if (
    classified.classification === "ordinary-mail" ||
    classified.classification === "outbound-copy" ||
    classified.evidence.senderDomain === null
  ) {
    return true;
  }

  await input.env.INGEST_QUEUE.send({
    kind: INBOUND_COPY_KIND,
    receiptId: input.receiptId?.() ?? crypto.randomUUID(),
    tenantId: resolution.tenantId,
    correspondent: { senderDomain: classified.evidence.senderDomain },
    receivedAt: input.receivedAt,
    classification: classified.classification,
    headers: classified.evidence,
    verdictProvenance: classified.verdictProvenance,
  });
  return true;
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

function sameReportingDomain(identity: InboundRecipientIdentity, reportingDomain: string): boolean {
  return identity.reportingDomain === reportingDomain.trim().toLowerCase().replace(/\.$/, "");
}
