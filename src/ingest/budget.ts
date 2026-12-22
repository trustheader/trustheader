import { DecodeError } from "./decode/errors";

export type IngestBudgetScope =
  "receipt" | "recipient-window" | "tenant-batch" | "retention-window";

export type IngestBudgetDisposition = "admit" | "reject" | "defer";

export interface IngestBudgetDecision {
  readonly dimension: string;
  readonly scope: IngestBudgetScope;
  readonly maximum: number;
  readonly attempted: number;
  readonly disposition: IngestBudgetDisposition;
  readonly reason: string;
}

export const RECEIPT_INGEST_BUDGET_LIMITS = Object.freeze({
  mimeHeaders: 1_024,
  mimeParts: 128,
  mimeAttachments: 64,
  /** A message at the raw size ceiling in ordinary base64 has about 400,000 lines. */
  mimeBodyLines: 500_000,
  archiveEntries: 128,
  aggregateRecords: 4_096,
  parsedChildren: 8_192,
  parseWarnings: 256,
  d1LogicalRows: 12_500,
  d1Statements: 900,
});

export type ReceiptIngestBudgetDimension = keyof typeof RECEIPT_INGEST_BUDGET_LIMITS;

/** One cardinality budget shared by every path processing a receipt. */
export class ReceiptIngestBudget {
  readonly #used: Record<ReceiptIngestBudgetDimension, number> = {
    mimeHeaders: 0,
    mimeParts: 0,
    mimeAttachments: 0,
    mimeBodyLines: 0,
    archiveEntries: 0,
    aggregateRecords: 0,
    parsedChildren: 0,
    parseWarnings: 0,
    d1LogicalRows: 0,
    d1Statements: 0,
  };

  charge(dimension: ReceiptIngestBudgetDimension, amount = 1): void {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new Error("receipt ingest budget charge must be a positive safe integer");
    }
    const maximum = RECEIPT_INGEST_BUDGET_LIMITS[dimension];
    const attempted = this.#used[dimension] + amount;
    if (!Number.isSafeInteger(attempted) || attempted > maximum) {
      throw new ReceiptIngestBudgetError(dimension, maximum, attempted);
    }
    this.#used[dimension] = attempted;
  }

  tryCharge(dimension: ReceiptIngestBudgetDimension, amount = 1): boolean {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new Error("receipt ingest budget charge must be a positive safe integer");
    }
    const maximum = RECEIPT_INGEST_BUDGET_LIMITS[dimension];
    const attempted = this.#used[dimension] + amount;
    if (!Number.isSafeInteger(attempted) || attempted > maximum) {
      return false;
    }
    this.#used[dimension] = attempted;
    return true;
  }

  used(dimension: ReceiptIngestBudgetDimension): number {
    return this.#used[dimension];
  }

  readonly allocationGuard = (
    dimension: "mimeHeaders" | "mimeParts" | "mimeAttachments" | "mimeBodyLines",
  ): void => {
    this.charge(dimension);
  };
}

export const PARSE_WARNINGS_TRUNCATED_CODE = "parse-warnings-truncated" as const;

export function pushBenignParseWarning<
  TWarning extends {
    readonly code: string;
    readonly message: string;
    readonly path: string | null;
  },
>(budget: ReceiptIngestBudget, warnings: TWarning[], warning: TWarning): void {
  if (budget.tryCharge("parseWarnings")) {
    Array.prototype.push.call(warnings, warning);
    return;
  }
  const marker = {
    code: PARSE_WARNINGS_TRUNCATED_CODE,
    message: "Additional parse warnings were omitted after reaching the storage ceiling.",
    path: null,
  } as TWarning;
  if (warnings.length === 0) {
    Array.prototype.push.call(warnings, marker);
  } else if (warnings[warnings.length - 1]?.code !== PARSE_WARNINGS_TRUNCATED_CODE) {
    warnings[warnings.length - 1] = marker;
  }
}

export class ReceiptIngestBudgetError extends DecodeError {
  constructor(
    readonly dimension: ReceiptIngestBudgetDimension,
    readonly maximum: number,
    readonly attempted: number,
  ) {
    super(
      `hostile input cardinality exceeds ${dimension} maximum ${String(maximum)} (attempted ${String(attempted)})`,
      "cardinality-budget-exceeded",
    );
    this.name = "ReceiptIngestBudgetError";
  }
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
