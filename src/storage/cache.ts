/**
 * DNS answers live for one hour when present and five minutes when absent.
 * IP enrichment is stable enough to retain for seven days. This module has no
 * generic write operation: KV is not an authoritative store, counter, or
 * deduplication mechanism because it has no atomic compare-and-swap.
 */
export const CACHE_TTL_SECONDS = {
  dnsPositive: 60 * 60,
  dnsNegative: 5 * 60,
  ipEnrichment: 7 * 24 * 60 * 60,
} as const;

export interface CacheWriter {
  put(
    key: string,
    value: string,
    options: { expirationTtl: number },
  ): Promise<void>;
}

export async function cacheDnsAnswer(
  cache: CacheWriter,
  query: string,
  answer: { present: boolean },
): Promise<void> {
  const cacheClass = answer.present ? 'positive' : 'negative';
  const expirationTtl = answer.present
    ? CACHE_TTL_SECONDS.dnsPositive
    : CACHE_TTL_SECONDS.dnsNegative;
  await cache.put(`dns/${cacheClass}/${query}`, JSON.stringify(answer), {
    expirationTtl,
  });
}

export async function cacheIpEnrichment(
  cache: CacheWriter,
  address: string,
  enrichment: { asn: number | null },
): Promise<void> {
  await cache.put(`enrichment/${address}`, JSON.stringify(enrichment), {
    expirationTtl: CACHE_TTL_SECONDS.ipEnrichment,
  });
}
