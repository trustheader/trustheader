/**
 * Maximum bound parameters per statement, including one tenant or cutoff binding, so every query stays safely
 * below Cloudflare D1's 100-bound-parameter ceiling even alongside tenant and
 * filter bindings.
 */
export const D1_IN_CLAUSE_CHUNK_SIZE = 90;

export function chunkArray<T>(
  items: readonly T[],
  chunkSize: number = D1_IN_CLAUSE_CHUNK_SIZE - 1,
): readonly (readonly T[])[] {
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
    throw new Error("chunkSize must be a positive safe integer");
  }
  const chunks: (readonly T[])[] = [];
  for (let offset = 0; offset < items.length; offset += chunkSize) {
    chunks.push(items.slice(offset, offset + chunkSize));
  }
  return chunks;
}
