/** Bound a stored message count before the database driver converts it to a number. */
export function messageCountSql(expression: string): string {
  return `CAST(MIN(MAX(${expression}, 0), ${Number.MAX_SAFE_INTEGER}) AS INTEGER)`;
}

/** Sum non-negative counts in SQLite, returning zero for an empty group. */
export function messageTotalSql(expression: string): string {
  return messageCountSql(`TOTAL(${expression})`);
}

/** Combine already validated, non-negative message counts. */
export function addMessages(left: number, right: number): number {
  return Math.min(left + right, Number.MAX_SAFE_INTEGER);
}
