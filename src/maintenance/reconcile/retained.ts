import type { IngestMessage } from "../../shared/types";
import { PermanentQueueFailure } from "../../storage/queue-consumer";

export const MAX_RECONCILIATION_BATCH_ITEMS = 100;

/**
 * Receipt-level provenance is deliberately independent of parser output. A
 * reconciliation adapter may supply a category only from trusted lifecycle or
 * operator evidence; payload contents never establish their own provenance.
 */
export type ReceiptProvenance =
  | "campaign-operator"
  | "structurally-invalid-non-report"
  | "standards-shaped-parser-routing-gap"
  | "unavailable";

/** A caller supplies a tenant-owned triage identity, never a shared R2 key. */
export interface ReconciliationCandidate {
  readonly tenantId: string;
  readonly triageId: number;
}

export interface ResolvedReconciliationReference {
  readonly message: IngestMessage;
  readonly provenance: Exclude<ReceiptProvenance, "unavailable"> | null;
}

export interface ReconciliationOwnershipResolver {
  /**
   * Resolve through tenant-scoped D1 state and return only an active unresolved
   * classification. Foreign, absent, and already-resolved identities all
   * return null without revealing which case applied.
   */
  resolveOwnedUnresolved(
    candidate: ReconciliationCandidate,
  ): Promise<ResolvedReconciliationReference | null>;

  /** Re-read the tenant-owned classification after processing; never infer success from return. */
  isStillUnresolved(candidate: ReconciliationCandidate): Promise<boolean>;
}

export interface ReconciliationReceiptStore {
  /**
   * Upsert (tenant_id, r2_key), retaining the original received_at, parsed_at,
   * resolved_at and lifecycle annotations on conflict.
   */
  upsertPreservingFirst(
    message: IngestMessage,
    provenance: ReceiptProvenance,
    observedAt: string,
  ): Promise<void>;

  /** Set parsed_at only when a child was stored, and only when it is still null. */
  markParsedIfStoredPreservingFirst(message: IngestMessage, observedAt: string): Promise<void>;
}

export type ReconciliationTargetType = "dmarc-failure" | "tlsrpt";

export interface ReconciliationProcessor {
  process(message: IngestMessage, attempts: number): Promise<ReconciliationTargetType>;
}

export interface ReconciliationScreeningStore {
  /** Record a successfully resolved candidate. Retryable work must remain unmarked. */
  recordResolved(
    candidate: ReconciliationCandidate,
    message: IngestMessage,
    targetType: ReconciliationTargetType,
    screenedAt: string,
  ): Promise<void>;
}

export interface ReconciliationDependencies {
  readonly ownership: ReconciliationOwnershipResolver;
  readonly receipts: ReconciliationReceiptStore;
  /** The production archived processor is the hardened archive/decode/parser/storage path. */
  readonly processor: ReconciliationProcessor;
  readonly screening: ReconciliationScreeningStore;
  readonly now?: () => Date;
}

export interface ReconciliationSummary {
  readonly selected: number;
  readonly resolved: number;
  readonly rejected: number;
  readonly unresolved: number;
  readonly unavailable: number;
  readonly failed: number;
}

/**
 * Reconcile a bounded batch sequentially. Ownership resolution is the only
 * operation permitted before the resolved tenant identity is checked. The
 * production processor retains existing child dedupe keys, parser ceilings,
 * triage history and resolve-only-while-unresolved semantics.
 */
export async function reconcileRetainedBatch(
  candidates: readonly ReconciliationCandidate[],
  dependencies: ReconciliationDependencies,
  options: { readonly maxItems: number },
): Promise<ReconciliationSummary> {
  const maxItems = boundedItemCount(options.maxItems);
  const selected = candidates.slice(0, maxItems);
  const counts = { resolved: 0, rejected: 0, unresolved: 0, unavailable: 0, failed: 0 };
  const now = dependencies.now ?? (() => new Date());

  for (const candidate of selected) {
    let reference: ResolvedReconciliationReference | null;
    try {
      reference = await dependencies.ownership.resolveOwnedUnresolved(candidate);
    } catch {
      counts.failed += 1;
      continue;
    }
    if (reference === null) {
      counts.unavailable += 1;
      continue;
    }
    if (!isOwnedReference(candidate, reference)) {
      counts.failed += 1;
      continue;
    }

    // A known failure report loses envelope local parts before parsing. For an
    // unknown MIME message, the production processor applies the same floor as
    // soon as it detects the failure child and before any write. Its parser
    // result types make body, subject and unnamed headers unrepresentable.
    const message = privacyFlooredMessage(reference.message);
    const observedAt = now().toISOString();
    try {
      await dependencies.receipts.upsertPreservingFirst(
        message,
        reference.provenance ?? "unavailable",
        observedAt,
      );
    } catch {
      counts.failed += 1;
      continue;
    }

    let targetType: ReconciliationTargetType | null = null;
    let outcome: "resolved" | "rejected" | "unresolved" | "failed" = "resolved";
    try {
      targetType = await dependencies.processor.process(message, 1);
    } catch (error: unknown) {
      outcome = error instanceof PermanentQueueFailure ? "rejected" : "failed";
    }
    try {
      await dependencies.receipts.markParsedIfStoredPreservingFirst(message, observedAt);
    } catch {
      outcome = "failed";
    }
    if (outcome === "resolved") {
      try {
        outcome = (await dependencies.ownership.isStillUnresolved(candidate))
          ? "unresolved"
          : "resolved";
      } catch {
        outcome = "failed";
      }
    }
    if (outcome === "resolved" && targetType !== null) {
      try {
        await dependencies.screening.recordResolved(candidate, message, targetType, observedAt);
      } catch {
        outcome = "failed";
      }
    }
    counts[outcome] += 1;
  }

  return { selected: selected.length, ...counts };
}

function boundedItemCount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_RECONCILIATION_BATCH_ITEMS) {
    throw new Error(
      `reconciliation maxItems must be an integer from 1 to ${String(MAX_RECONCILIATION_BATCH_ITEMS)}`,
    );
  }
  return value;
}

function isOwnedReference(
  candidate: ReconciliationCandidate,
  reference: ResolvedReconciliationReference,
): boolean {
  return (
    candidate.tenantId.trim() !== "" &&
    Number.isSafeInteger(candidate.triageId) &&
    candidate.triageId > 0 &&
    reference.message.tenantId === candidate.tenantId &&
    reference.message.r2Key.trim() !== ""
  );
}

function privacyFlooredMessage(message: IngestMessage): IngestMessage {
  // Unknown MIME is privacy-scoped by the production processor as soon as it
  // detects a failure-report child. Preserve aggregate/TLS envelope evidence
  // here because it participates in authenticity assessment.
  if (message.reportTypeHint !== "dmarc-failure") return message;
  return {
    ...message,
    envelopeFrom: addressDomain(message.envelopeFrom),
    envelopeTo: addressDomain(message.envelopeTo),
    messageId: null,
  };
}

function addressDomain(value: string): string {
  const normalized = value.trim().toLowerCase();
  const separator = normalized.lastIndexOf("@");
  const domain = (separator >= 0 ? normalized.slice(separator + 1) : normalized)
    .replace(/\.$/u, "")
    .trim();
  return domain.length > 0 && !/[\s@<>]/u.test(domain) ? domain : "unknown.invalid";
}
