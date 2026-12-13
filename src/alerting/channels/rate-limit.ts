export interface ChannelRateLimit {
  readonly maxPerWindow: number;
  readonly windowMs: number;
}

export interface ChannelRateLimiter {
  readonly maxPerWindow: number;
  readonly windowMs: number;
  canAllow(key: string, nowMs: number): boolean;
  allow(key: string, nowMs: number): boolean;
}

export const DEFAULT_CHANNEL_RATE_LIMIT: ChannelRateLimit = {
  maxPerWindow: 10,
  windowMs: 60_000,
};
const MAX_TRACKED_WINDOWS = 256;

export function createChannelRateLimiter(
  configured: ChannelRateLimit = DEFAULT_CHANNEL_RATE_LIMIT,
): ChannelRateLimiter {
  validateRateLimit(configured);
  const windows = new Map<string, { startedAt: number; count: number }>();
  const canAllow = (key: string, nowMs: number): boolean => {
    const current = windows.get(key);
    return (
      current === undefined ||
      nowMs < current.startedAt ||
      nowMs - current.startedAt >= configured.windowMs ||
      current.count < configured.maxPerWindow
    );
  };
  return {
    maxPerWindow: configured.maxPerWindow,
    windowMs: configured.windowMs,
    canAllow,
    allow(key, nowMs) {
      const current = windows.get(key);
      if (
        current === undefined ||
        nowMs < current.startedAt ||
        nowMs - current.startedAt >= configured.windowMs
      ) {
        if (current !== undefined) windows.delete(key);
        if (current === undefined && windows.size >= MAX_TRACKED_WINDOWS) {
          const oldest = windows.keys().next().value;
          if (typeof oldest === "string") windows.delete(oldest);
        }
        windows.set(key, { startedAt: nowMs, count: 1 });
        return true;
      }
      if (current.count >= configured.maxPerWindow) return false;
      current.count += 1;
      return true;
    },
  };
}

function validateRateLimit(configured: ChannelRateLimit): void {
  if (
    !Number.isSafeInteger(configured.maxPerWindow) ||
    configured.maxPerWindow < 1 ||
    !Number.isSafeInteger(configured.windowMs) ||
    configured.windowMs < 1
  ) {
    throw new Error("alert channel rate limit is invalid");
  }
}
