export const MAX_TLS_QUERY_ROWS = 5_000;

export interface BoundedRowsResult<T> {
  readonly rows: readonly T[];
  readonly truncated: boolean;
}

export interface SaturatedValue {
  readonly value: number;
  readonly saturated: boolean;
}

export function sliceBoundedRows<T>(
  rows: readonly T[],
  limit = MAX_TLS_QUERY_ROWS,
): BoundedRowsResult<T> {
  const truncated = rows.length > limit;
  return {
    rows: truncated ? rows.slice(0, limit) : rows,
    truncated,
  };
}

export function saturatingAdd(left: number, right: number): SaturatedValue {
  if (left > Number.MAX_SAFE_INTEGER - right) {
    return { value: Number.MAX_SAFE_INTEGER, saturated: true };
  }
  return { value: left + right, saturated: false };
}

export function saturatingSessionCount(
  value: unknown,
  field: string,
  invalidMessage: (field: string) => string,
  sqlSaturatedFlag?: unknown,
): SaturatedValue {
  const flagSaturated = sqlSaturatedFlag === 1 || sqlSaturatedFlag === true;
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new Error(invalidMessage(field));
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      return { value: Number.MAX_SAFE_INTEGER, saturated: true };
    }
    return { value: Number(value), saturated: flagSaturated };
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(invalidMessage(field));
  }
  if (value > Number.MAX_SAFE_INTEGER) {
    return { value: Number.MAX_SAFE_INTEGER, saturated: true };
  }
  if (!Number.isInteger(value)) {
    throw new Error(invalidMessage(field));
  }
  return { value, saturated: flagSaturated };
}
