import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import {
  INBOUND_EXTRACTION_REJECTION_REASONS,
  type InboundExtractionDiagnosticReason,
} from "../../shared/inbound-extraction-reasons";

export { INBOUND_EXTRACTION_REJECTION_REASONS, type InboundExtractionDiagnosticReason };

type InboundExtractionRejectionReason = InboundExtractionDiagnosticReason;

export interface InboundExtractionLossWindow {
  readonly start: string;
  readonly end: string;
}

export interface InboundExtractionLossObservation {
  readonly window: InboundExtractionLossWindow;
  readonly observationState: "partial" | "unavailable";
  readonly recordedRejections: number | null;
  readonly byReason: readonly {
    readonly reason: InboundExtractionRejectionReason;
    readonly count: number;
  }[];
  readonly rejectionShare: null;
}

export interface InboundExtractionLossReader {
  read(
    tenantId: string,
    window: InboundExtractionLossWindow,
  ): Promise<InboundExtractionLossObservation>;
}

export interface InboundExtractionLossReadDependencies {
  readonly inboundExtractionLoss?: InboundExtractionLossReader;
  readonly now?: () => Date;
}

interface AggregateRow {
  readonly reason: unknown;
  readonly rejection_count: unknown;
}

export function createD1InboundExtractionLossReader(
  database: TenantDatabase,
): InboundExtractionLossReader {
  return Object.freeze({
    async read(tenantId: string, window: InboundExtractionLossWindow) {
      const requested = normalizedWindow(window);
      const contained = wholeMinutesContainedBy(requested);
      if (contained === null) return unavailable(requested);
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT reason, SUM(rejection_count) AS rejection_count
           FROM inbound_extraction_rejection_bucket
          WHERE tenant_id = ?
            AND bucket_start >= ?
            AND bucket_start < ?
          GROUP BY reason
          ORDER BY reason`,
        [contained.start, contained.end],
      ).all();
      const byReason = Object.freeze(result.results.map(rowFromAggregate));
      if (byReason.length === 0) return unavailable(requested);
      return Object.freeze({
        window: requested,
        observationState: "partial",
        recordedRejections: sumCounts(byReason),
        byReason,
        rejectionShare: null,
      });
    },
  });
}

export function trailingInboundExtractionLossWindow(now: Date): InboundExtractionLossWindow {
  const end = new Date(now.getTime());
  end.setUTCSeconds(0, 0);
  if (!Number.isFinite(end.getTime())) throw new Error("Inbound extraction-loss clock is invalid.");
  const start = new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
  return Object.freeze({ start: start.toISOString(), end: end.toISOString() });
}

export async function readInboundExtractionLoss(
  dependencies: InboundExtractionLossReadDependencies,
  tenantId: string,
): Promise<InboundExtractionLossObservation> {
  const window = trailingInboundExtractionLossWindow((dependencies.now ?? (() => new Date()))());
  if (dependencies.inboundExtractionLoss === undefined) return unavailable(window);
  try {
    return await dependencies.inboundExtractionLoss.read(tenantId, window);
  } catch {
    return unavailable(window);
  }
}

function normalizedWindow(window: InboundExtractionLossWindow): InboundExtractionLossWindow {
  const start = normalizedTimestamp(window.start, "start");
  const end = normalizedTimestamp(window.end, "end");
  if (Date.parse(end) <= Date.parse(start))
    throw new Error("Inbound extraction-loss window is invalid.");
  return Object.freeze({ start, end });
}

function normalizedTimestamp(value: string, label: string): string {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error(`Inbound extraction-loss window ${label} is invalid.`);
  }
  return parsed.toISOString();
}

function wholeMinutesContainedBy(
  window: InboundExtractionLossWindow,
): InboundExtractionLossWindow | null {
  const start = new Date(window.start);
  const end = new Date(window.end);
  const first = Math.ceil(start.getTime() / 60_000) * 60_000;
  const exclusiveEnd = Math.floor(end.getTime() / 60_000) * 60_000;
  if (first >= exclusiveEnd) return null;
  return Object.freeze({
    start: new Date(first).toISOString(),
    end: new Date(exclusiveEnd).toISOString(),
  });
}

function rowFromAggregate(value: unknown): {
  readonly reason: InboundExtractionRejectionReason;
  readonly count: number;
} {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Inbound extraction-loss row is invalid.");
  }
  const row = value as AggregateRow;
  if (!isReason(row.reason) || !positiveSafeInteger(row.rejection_count)) {
    throw new Error("Inbound extraction-loss row is invalid.");
  }
  return Object.freeze({ reason: row.reason, count: row.rejection_count });
}

function isReason(value: unknown): value is InboundExtractionRejectionReason {
  return typeof value === "string" && INBOUND_EXTRACTION_REJECTION_REASONS.includes(value as never);
}

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function sumCounts(byReason: readonly { readonly count: number }[]): number {
  const count = byReason.reduce((total, item) => total + item.count, 0);
  if (!Number.isSafeInteger(count) || count < 1)
    throw new Error("Inbound extraction-loss count is invalid.");
  return count;
}

function unavailable(window: InboundExtractionLossWindow): InboundExtractionLossObservation {
  return Object.freeze({
    window,
    observationState: "unavailable",
    recordedRejections: null,
    byReason: Object.freeze([]),
    rejectionShare: null,
  });
}
