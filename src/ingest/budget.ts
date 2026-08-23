export type IngestBudgetScope =
  | "receipt"
  | "recipient-window"
  | "tenant-batch"
  | "retention-window";

export type IngestBudgetDisposition = "admit" | "reject" | "defer";

export interface IngestBudgetDecision {
  readonly dimension: string;
  readonly scope: IngestBudgetScope;
  readonly maximum: number;
  readonly attempted: number;
  readonly disposition: IngestBudgetDisposition;
  readonly reason: string;
}

export function budgetDecision(input: IngestBudgetDecision): IngestBudgetDecision {
  if (
    input.dimension.trim() === "" ||
    input.reason.trim() === "" ||
    !Number.isSafeInteger(input.maximum) ||
    input.maximum < 0 ||
    !Number.isSafeInteger(input.attempted) ||
    input.attempted < 0
  ) {
    throw new Error("ingest budget decision is invalid");
  }
  return { ...input };
}
