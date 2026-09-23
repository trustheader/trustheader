import { describe, expect, it, vi } from "vitest";

import { defaultFetch } from "../../src/shared/fetcher";
import type { Resolver } from "../../src/shared/resolver";
import { createScheduledCorrespondentAssessmentContext } from "../../src/workers/processor";

describe("scheduled correspondent posture composition", () => {
  it("supplies the receiver-safe fetch wrapper without making a live request", async () => {
    const originalFetch = globalThis.fetch;
    const fetcher = vi.fn(function (this: typeof globalThis) {
      expect(this).toBe(globalThis);
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    globalThis.fetch = fetcher as typeof fetch;
    const resolver: Resolver = {
      query: vi.fn(() => Promise.reject(new Error("DNS must not be queried by composition"))),
    };

    try {
      const context = createScheduledCorrespondentAssessmentContext({
        domain: "mail.example",
        resolver,
        reportingDomain: "reports.example",
      });

      expect(context.fetcher).toBe(defaultFetch);
      await expect(
        context.fetcher?.("https://example.invalid/no-live-request"),
      ).resolves.toMatchObject({ status: 204 });
      expect(fetcher).toHaveBeenCalledOnce();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
