import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthenticatedApiRateLimiter } from "../../src/coordination/authenticated-api-rate-limiter";

const epoch = Date.parse("2026-08-22T08:00:00.000Z");
const directionalSampleCount = 20;

afterEach(() => {
  vi.useRealTimers();
});

describe("AuthenticatedApiRateLimiter", () => {
  it("admits exactly 100 requests in a rolling 60-second window", async () => {
    freezeTime();
    const limiter = stub("boundary");

    const firstHundred = await Promise.all(Array.from({ length: 100 }, () => limiter.admit()));
    const request101 = await limiter.admit();

    expect(firstHundred.every((decision) => decision.admitted)).toBe(true);
    expect(request101).toEqual({ admitted: false, retryAfterSeconds: 60 });
  });

  it("serializes concurrent callers from separate stubs for one identity", async () => {
    freezeTime();
    const firstOrigin = stub("shared-identity");
    const secondOrigin = stub("shared-identity");

    const decisions = await Promise.all([
      ...Array.from({ length: 60 }, () => firstOrigin.admit()),
      ...Array.from({ length: 60 }, () => secondOrigin.admit()),
    ]);

    expect(decisions.filter((decision) => decision.admitted)).toHaveLength(100);
    expect(decisions.filter((decision) => !decision.admitted)).toHaveLength(20);
  });

  it("recovers when the oldest admission leaves the rolling window", async () => {
    freezeTime();
    const limiter = stub("recovery");
    await Promise.all(Array.from({ length: 100 }, () => limiter.admit()));

    vi.setSystemTime(epoch + 59_999);
    await expect(limiter.admit()).resolves.toEqual({ admitted: false, retryAfterSeconds: 1 });

    vi.setSystemTime(epoch + 60_000);
    await expect(limiter.admit()).resolves.toEqual({ admitted: true, retryAfterSeconds: 0 });
  });

  it("does not count an idempotent retry as another admission", async () => {
    freezeTime();
    const limiter = stub("idempotent-retry");

    await expect(limiter.admit("same-request")).resolves.toEqual({
      admitted: true,
      retryAfterSeconds: 0,
    });
    await expect(limiter.admit("same-request")).resolves.toEqual({
      admitted: true,
      retryAfterSeconds: 0,
    });
    const remaining = await Promise.all(
      Array.from({ length: 99 }, (_, index) => limiter.admit(`other-request-${index}`)),
    );
    expect(remaining.every((decision) => decision.admitted)).toBe(true);

    await expect(limiter.admit("request-101")).resolves.toEqual({
      admitted: false,
      retryAfterSeconds: 60,
    });
  });

  it("records local directional RPC overhead without treating it as platform latency", async () => {
    const limiter = stub(`measurement-${crypto.randomUUID()}`);
    await limiter.admit();
    const directSamples: number[] = [];
    const durableObjectSamples: number[] = [];

    for (let index = 0; index < directionalSampleCount; index += 1) {
      const startedAt = performance.now();
      await Promise.resolve({ admitted: true, retryAfterSeconds: 0 });
      directSamples.push(performance.now() - startedAt);
    }
    for (let index = 0; index < directionalSampleCount; index += 1) {
      const startedAt = performance.now();
      await limiter.admit();
      durableObjectSamples.push(performance.now() - startedAt);
    }

    const measurement = {
      kind: "local-directional-only",
      directInProcess: summarize(directSamples),
      durableObjectRpc: summarize(durableObjectSamples),
    };
    console.log(
      JSON.stringify({ event: "authenticated-api-rate-limit-measurement", ...measurement }),
    );

    expect(measurement.durableObjectRpc.samples).toBe(directionalSampleCount);
  });
});

function freezeTime(): void {
  vi.useFakeTimers();
  vi.setSystemTime(epoch);
}

function summarize(samples: number[]): { samples: number; medianMs: number; p95Ms: number } {
  const ordered = [...samples].sort((left, right) => left - right);
  return {
    samples: ordered.length,
    medianMs: percentile(ordered, 0.5),
    p95Ms: percentile(ordered, 0.95),
  };
}

function percentile(ordered: number[], quantile: number): number {
  const index = Math.min(ordered.length - 1, Math.ceil(ordered.length * quantile) - 1);
  return Number((ordered[index] ?? 0).toFixed(3));
}

function stub(name: string): DurableObjectStub<AuthenticatedApiRateLimiter> {
  const namespace = (env as unknown as TestEnvironment).AUTHENTICATED_API_RATE_LIMITER;
  return namespace.getByName(name);
}

interface TestEnvironment {
  readonly AUTHENTICATED_API_RATE_LIMITER: DurableObjectNamespace<AuthenticatedApiRateLimiter>;
}
