import { describe, expect, it, vi } from "vitest";

import blocklistPlugin, {
  BLOCKLIST_REPUTATION_CODES,
  checkBlocklistIps,
  classifyBlocklistResponse,
  isBlocklistCheckConfigured,
} from "../../../../src/assessment/checks/blocklist/assessment";
import { createDohBlocklistResolver } from "../../../../src/assessment/checks/blocklist/dns";
import { BLOCKLIST_DELISTING_GUIDANCE } from "../../../../src/reference-data/blocklist-delisting";

describe("blocklist deployment readiness", () => {
  it.each([
    [{ enabled: true, hasKeyBinding: true }, true],
    [{ enabled: false, hasKeyBinding: true }, false],
    [{ enabled: undefined, hasKeyBinding: true }, false],
    [{ enabled: true, hasKeyBinding: false }, false],
    [{ enabled: false, hasKeyBinding: false }, false],
  ] as const)("requires explicit enablement and a key binding", (configuration, expected) => {
    expect(isBlocklistCheckConfigured(configuration)).toBe(expected);
  });
});

describe("blocklist response classification", () => {
  it("has immutable guidance for every emitted reputation class", () => {
    const emittedClasses = new Set(Object.values(BLOCKLIST_REPUTATION_CODES));

    expect(Object.keys(BLOCKLIST_DELISTING_GUIDANCE).sort()).toEqual([...emittedClasses].sort());
    for (const reputation of emittedClasses) {
      const entry = BLOCKLIST_DELISTING_GUIDANCE[reputation];
      expect(entry.provider).toBe("Spamhaus");
      expect(entry.listName.length).toBeGreaterThan(0);
      expect(entry.processUrl).toMatch(/^https:\/\//u);
      expect(entry.evidence.length).toBeGreaterThan(0);
      expect(Object.isFrozen(entry)).toBe(true);
    }
    expect(Object.isFrozen(BLOCKLIST_DELISTING_GUIDANCE)).toBe(true);
    expect(BLOCKLIST_DELISTING_GUIDANCE.drop.evidence).toContain(
      "no separate DROP removal request",
    );
  });

  it("is explicitly unavailable when no deployment key is configured", async () => {
    const query = vi.fn();

    const [result] = await checkBlocklistIps(["192.0.2.1"], {
      enabled: true,
      resolver: { query },
    });

    expect(result).toMatchObject({
      ip: "192.0.2.1",
      status: "unavailable",
      reason: "unconfigured",
      listings: [],
    });
    expect(query).not.toHaveBeenCalled();
  });

  it("is off by default and does not turn absence into an empty result", async () => {
    const query = vi.fn();

    const [result] = await checkBlocklistIps(["192.0.2.1"], {
      key: "deployment-key",
      resolver: { query },
    });

    expect(result?.status).toBe("unavailable");
    expect(result?.reason).toBe("disabled");
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ["127.255.255.252", "provider-sentinel"],
    ["127.255.255.254", "public-resolver"],
    ["127.255.255.255", "rate-limited"],
  ] as const)("never treats sentinel %s as a listing", (answer, reason) => {
    const result = classifyBlocklistResponse("192.0.2.1", {
      transport: "json",
      message: {
        Status: 0,
        Answer: [{ name: "query.invalid", type: 1, TTL: 60, data: answer }],
      },
    });

    expect(result).toMatchObject({
      status: "unavailable",
      reason,
      listings: [],
    });
  });

  it("preserves distinct reputation classes and keeps dynamic-range evidence informational", () => {
    expect(BLOCKLIST_REPUTATION_CODES).toMatchObject({
      "127.0.0.2": "sbl",
      "127.0.0.3": "css",
      "127.0.0.4": "xbl",
      "127.0.0.9": "drop",
      "127.0.0.10": "dynamic-range",
      "127.0.0.11": "dynamic-range",
    });

    const malicious = classifyBlocklistResponse("192.0.2.1", {
      transport: "json",
      message: {
        Status: 0,
        Answer: [
          { name: "query.invalid", type: 1, TTL: 60, data: "127.0.0.2" },
          { name: "query.invalid", type: 1, TTL: 60, data: "127.0.0.4" },
        ],
      },
    });
    expect(malicious.status).toBe("listed");
    expect(malicious.listings.map(({ reputation }) => reputation)).toEqual(["sbl", "xbl"]);

    const dynamic = classifyBlocklistResponse("192.0.2.1", {
      transport: "json",
      message: {
        Status: 0,
        Answer: [
          { name: "query.invalid", type: 1, TTL: 60, data: "127.0.0.10" },
          { name: "query.invalid", type: 1, TTL: 60, data: "127.0.0.11" },
        ],
      },
    });
    expect(dynamic.status).toBe("informational");
    expect(dynamic.listings.every(({ informational }) => informational)).toBe(true);
  });

  it("does not guess at an unknown provider code", () => {
    const result = classifyBlocklistResponse("192.0.2.1", {
      transport: "json",
      message: {
        Status: 0,
        Answer: [{ name: "query.invalid", type: 1, TTL: 60, data: "127.0.0.12" }],
      },
    });

    expect(result).toMatchObject({
      status: "unavailable",
      reason: "unknown-provider-code",
      listings: [],
    });
  });

  it("deduplicates IP queries and bounds concurrent work", async () => {
    let active = 0;
    let maximum = 0;
    const query = vi.fn(() => {
      active += 1;
      maximum = Math.max(maximum, active);
      return Promise.resolve({
        transport: "json" as const,
        message: { Status: 0 },
      }).then((response) => {
        active -= 1;
        return response;
      });
    });

    const results = await checkBlocklistIps(
      ["192.0.2.1", "192.0.2.2", "192.0.2.1", "192.0.2.3", "192.0.2.4", "192.0.2.5"],
      {
        enabled: true,
        key: "deployment-key",
        resolver: { query },
        concurrency: 2,
      },
    );

    expect(results.map(({ ip }) => ip)).toEqual([
      "192.0.2.1",
      "192.0.2.2",
      "192.0.2.3",
      "192.0.2.4",
      "192.0.2.5",
    ]);
    expect(query).toHaveBeenCalledTimes(5);
    expect(maximum).toBeLessThanOrEqual(2);
  });
});

describe("blocklist finding guidance", () => {
  it("skips rather than passing when the stored address set was truncated", async () => {
    const query = vi.fn(() => {
      throw new Error("A truncated population must not query or pass");
    });
    const finding = await blocklistPlugin.check.run({
      domain: "example.test",
      resolver: { query },
      observedSourceIps: ["192.0.2.1"],
      observedSourceIpsComplete: false,
      blocklistEnabled: true,
      blocklistKey: "deployment-key",
    });

    expect(finding).toMatchObject({
      status: "skipped",
      observed: "The observed sender-address set exceeded the bounded assessment window.",
    });
    expect(finding.detail).toContain("cannot prove a clean result");
    expect(query).not.toHaveBeenCalled();
  });

  it("links every listed class to its process and remediation evidence", async () => {
    const finding = await blocklistPlugin.check.run({
      domain: "example.test",
      resolver: {
        query: () =>
          Promise.resolve({
            transport: "json" as const,
            message: {
              Status: 0,
              Answer: [
                { name: "query.invalid", type: 1, TTL: 60, data: "127.0.0.2" },
                { name: "query.invalid", type: 1, TTL: 60, data: "127.0.0.3" },
                { name: "query.invalid", type: 1, TTL: 60, data: "127.0.0.4" },
                { name: "query.invalid", type: 1, TTL: 60, data: "127.0.0.9" },
              ],
            },
          }),
      },
      observedSourceIps: ["192.0.2.1"],
      blocklistEnabled: true,
      blocklistKey: "deployment-key",
    });

    expect(finding.status).toBe("fail");
    for (const reputation of ["sbl", "css", "xbl", "drop"] as const) {
      const guidance = BLOCKLIST_DELISTING_GUIDANCE[reputation];
      expect(finding.detail).toContain(guidance.listName);
      expect(finding.detail).toContain(guidance.processUrl);
      expect(finding.detail).toContain(guidance.evidence);
    }
  });

  it("links the informational PBL guidance without turning it into a failure", async () => {
    const finding = await blocklistPlugin.check.run({
      domain: "example.test",
      resolver: {
        query: () =>
          Promise.resolve({
            transport: "json" as const,
            message: {
              Status: 0,
              Answer: [{ name: "query.invalid", type: 1, TTL: 60, data: "127.0.0.10" }],
            },
          }),
      },
      observedSourceIps: ["192.0.2.1"],
      blocklistEnabled: true,
      blocklistKey: "deployment-key",
    });

    const guidance = BLOCKLIST_DELISTING_GUIDANCE["dynamic-range"];
    expect(finding.status).toBe("info");
    expect(finding.detail).toContain(guidance.listName);
    expect(finding.detail).toContain(guidance.processUrl);
    expect(finding.detail).toContain(guidance.evidence);
  });
});

describe("direct DoH adapter", () => {
  it("uses the safe defaultFetch wrapper when no fetcher is injected", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            Status: 0,
            Answer: [{ name: "query.invalid", type: 1, TTL: 60, data: "127.0.0.2" }],
          }),
          { headers: { "content-type": "application/dns-json" } },
        ),
      ),
    );
    globalThis.fetch = fetchMock;
    try {
      const resolver = createDohBlocklistResolver("https://resolver.invalid/dns-query");
      const response = await resolver.query("query.invalid");

      expect(response.transport).toBe("json");
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects an oversized chunked response before buffering the full body", async () => {
    const body = trackedOversizedResponse(64 * 1024 + 1, JSON.stringify({ Status: 0 }));
    const resolver = createDohBlocklistResolver("https://resolver.invalid/dns-query", {
      fetcher: () => Promise.resolve(body.response),
    });

    await expect(resolver.query("query.invalid")).rejects.toThrow(
      "Blocklist DoH response exceeded its safety ceiling.",
    );
    expect(body.pulls()).toBe(1);
  });
});

function trackedOversizedResponse(
  firstChunkBytes: number,
  suffix: string,
): { readonly response: Response; readonly pulls: () => number } {
  let pulls = 0;
  const encoder = new TextEncoder();
  return {
    response: new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls += 1;
            if (pulls === 1) {
              controller.enqueue(encoder.encode(" ".repeat(firstChunkBytes)));
            } else {
              controller.enqueue(encoder.encode(suffix));
              controller.close();
            }
          },
        },
        { highWaterMark: 0 },
      ),
    ),
    pulls: () => pulls,
  };
}
