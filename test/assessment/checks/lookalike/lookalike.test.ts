import { describe, expect, it, vi } from "vitest";
import {
  buildPublicSuffixIndex,
  decodePublicSuffixIndex,
} from "../../../../src/assessment/checks/dmarc/public-suffix";
import {
  CERT_SPOTTER_ISSUANCES_URL,
  type CtIssuance,
  createPrimaryCtClient,
  type DismissalKvNamespace,
  deduplicateLookalikeFindings,
  dismissalKey,
  generateLookalikePermutations,
  KvLookalikeDismissalStore,
  type LookalikeDismissalStore,
  queryCtCandidates,
  refreshCommunitySupplement,
  runLookalikeCron,
} from "../../../../src/assessment/checks/lookalike";

const NOW = Date.parse("2026-08-20T12:00:00.000Z");

function urlFromFetchInput(input: RequestInfo | URL): URL {
  if (input instanceof URL) return input;
  if (typeof input === "string") return new URL(input);
  return new URL(input.url);
}

describe("lookalike permutation generation", () => {
  it("covers every documented class, including true Unicode confusables", () => {
    const permutations = generateLookalikePermutations("example.invalid");
    const techniques = new Set(permutations.flatMap(({ techniques }) => techniques));

    expect(techniques).toEqual(
      new Set([
        "homoglyph",
        "bitsquatting",
        "transposition",
        "omission",
        "insertion",
        "repetition",
        "keyboard-adjacent",
        "hyphenation",
        "subdomain-insertion",
        "vowel-swap",
        "pluralisation",
        "tld-swap",
      ]),
    );
    expect(permutations.some(({ candidate }) => candidate.startsWith("xn--"))).toBe(true);
    expect(permutations.every(({ candidate }) => /^[\x20-\x7e]+$/u.test(candidate))).toBe(true);
    expect(
      permutations.some(
        ({ candidate }) =>
          candidate === "login.example.invalid" ||
          candidate === "mail.example.invalid" ||
          candidate.endsWith(".example.invalid"),
      ),
    ).toBe(false);
    expect(permutations.some(({ candidate }) => candidate === "example.net")).toBe(true);
    expect(permutations.some(({ candidate }) => candidate === "exam-ple.invalid")).toBe(true);
    expect(permutations.some(({ candidate }) => candidate === "examples.invalid")).toBe(true);
    expect(permutations).not.toContainEqual(
      expect.objectContaining({ candidate: "example.invalid" }),
    );
    expect(permutations.length).toBeGreaterThan(100);
    expect(permutations.length).toBeLessThan(400);
  });

  it("is deterministic and deduplicates technique collisions", () => {
    const first = generateLookalikePermutations("example.invalid");
    const second = generateLookalikePermutations("example.invalid");

    expect(second).toEqual(first);
    expect(new Set(first.map(({ candidate }) => candidate)).size).toBe(first.length);
    expect(first.every(({ candidate }) => !candidate.includes(".."))).toBe(true);
  });

  it("uses the supplied public-suffix index for multi-label suffixes", () => {
    const publicSuffixIndex = decodePublicSuffixIndex(buildPublicSuffixIndex("com\nuk\nco.uk\n"));
    const permutations = generateLookalikePermutations("mail.example.co.uk", {
      publicSuffixIndex,
    });

    expect(permutations).toContainEqual(expect.objectContaining({ candidate: "examples.co.uk" }));
    expect(permutations).not.toContainEqual(expect.objectContaining({ candidate: "examples.uk" }));
  });
});

describe("keyless primary CT client", () => {
  it("queries only the provider hostname and completes after the terminal page", async () => {
    const fetcher = vi.fn<typeof fetch>((input) =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            urlFromFetchInput(input).searchParams.has("after")
              ? []
              : [
                  {
                    id: "issuance-1",
                    tbs_sha256: "tbs-1",
                    cert_sha256: "cert-1",
                    dns_names: ["examp1e.invalid"],
                    not_before: "2026-08-20T11:00:00Z",
                    not_after: "2026-09-20T11:00:00Z",
                  },
                ],
          ),
          { headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const client = createPrimaryCtClient({
      fetcher,
      now: () => NOW,
      sleep: () => Promise.resolve(),
      minIntervalMs: 0,
    });

    const result = await client.query("examp1e.invalid");
    const request = fetcher.mock.calls[0]?.[0];
    if (request === undefined) throw new Error("The CT request was not made.");
    const url = urlFromFetchInput(request);

    expect(url.origin + url.pathname).toBe(CERT_SPOTTER_ISSUANCES_URL);
    expect(url.searchParams.get("domain")).toBe("examp1e.invalid");
    expect(url.searchParams.get("include_subdomains")).toBe("false");
    expect(url.searchParams.get("match_wildcards")).toBe("false");
    expect(url.searchParams.getAll("expand")).toEqual(["dns_names"]);
    expect(url.hostname).not.toBe("examp1e.invalid");
    expect(result.status).toBe("complete");
    expect(result.issuances[0]?.id).toBe("issuance-1");
    expect(fetcher).toHaveBeenCalledTimes(2);
    const secondRequest = fetcher.mock.calls[1]?.[0];
    if (secondRequest === undefined) throw new Error("Missing second CT request");
    expect(urlFromFetchInput(secondRequest).searchParams.get("after")).toBe("issuance-1");
  });

  it("finds an issuance on a later page", async () => {
    const afterValues: Array<string | null> = [];
    const fetcher = vi.fn<typeof fetch>((input) => {
      const after = urlFromFetchInput(input).searchParams.get("after");
      afterValues.push(after);
      const items =
        after === null
          ? [
              {
                id: "older",
                not_before: "2025-01-01T00:00:00Z",
                not_after: "2026-01-01T00:00:00Z",
              },
            ]
          : after === "older"
            ? [
                {
                  id: "later",
                  dns_names: ["examp1e.invalid"],
                  not_before: "2026-08-20T11:00:00Z",
                  not_after: "2026-09-20T11:00:00Z",
                },
              ]
            : [];
      return Promise.resolve(new Response(JSON.stringify(items)));
    });
    const client = createPrimaryCtClient({
      fetcher,
      now: () => NOW,
      minIntervalMs: 0,
    });

    const result = await client.query("examp1e.invalid");

    expect(afterValues).toEqual([null, "older", "later"]);
    expect(result.status).toBe("complete");
    expect(result.issuances.map(({ id }) => id)).toEqual(["later"]);
    expect(result.rejectedIssuances).toBe(1);
  });

  it("marks a page-bound or later-page failure unavailable without partial issuances", async () => {
    const issuance = {
      id: "still-more",
      dns_names: ["examp1e.invalid"],
      not_before: "2026-08-20T11:00:00Z",
      not_after: "2026-09-20T11:00:00Z",
    };
    const bounded = createPrimaryCtClient({
      fetcher: (input) =>
        Promise.resolve(
          new Response(
            JSON.stringify([
              {
                ...issuance,
                id: urlFromFetchInput(input).searchParams.has("after") ? "next" : "still-more",
              },
            ]),
          ),
        ),
      now: () => NOW,
      minIntervalMs: 0,
      maxPages: 2,
    });
    const failed = createPrimaryCtClient({
      fetcher: (input) =>
        Promise.resolve(
          urlFromFetchInput(input).searchParams.has("after")
            ? new Response("upstream error", { status: 503 })
            : new Response(JSON.stringify([issuance])),
        ),
      now: () => NOW,
      minIntervalMs: 0,
      maxRetries: 0,
    });

    await expect(bounded.query("examp1e.invalid")).resolves.toMatchObject({
      status: "unavailable",
      reason: "page-limit",
      issuances: [],
    });
    await expect(failed.query("examp1e.invalid")).resolves.toMatchObject({
      status: "unavailable",
      reason: "provider-error",
      issuances: [],
    });
  });

  it("honours Retry-After and retries transient provider responses at most twice", async () => {
    const events: string[] = [];
    const sleep = vi.fn((milliseconds: number) => {
      events.push(`sleep:${String(milliseconds)}`);
      return Promise.resolve();
    });
    const responses = [
      new Response(JSON.stringify({ code: "rate_limited" }), {
        status: 429,
        headers: { "retry-after": "2" },
      }),
      new Response(JSON.stringify({ code: "service_outage" }), {
        status: 503,
      }),
      new Response("[]"),
    ];
    const fetcher = vi.fn<typeof fetch>(() => {
      const response = responses.shift();
      if (response === undefined) throw new Error("Unexpected CT request.");
      events.push(`fetch:${String(response.status)}`);
      return Promise.resolve(response);
    });
    const client = createPrimaryCtClient({
      fetcher,
      now: () => NOW,
      sleep,
      minIntervalMs: 0,
      maxRetries: 2,
    });

    await expect(client.query("examp1e.invalid")).resolves.toMatchObject({
      status: "complete",
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(events).toEqual(["fetch:429", "sleep:2000", "fetch:503", "sleep:2000", "fetch:200"]);
  });

  it("reserves concurrent rate-limit slots before waiting", async () => {
    const sleep = vi.fn(() => Promise.resolve());
    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(new Response("[]")));
    const client = createPrimaryCtClient({
      fetcher,
      now: () => 0,
      sleep,
      minIntervalMs: 100,
    });

    await queryCtCandidates(client, ["a.invalid", "b.invalid", "c.invalid"], {
      concurrency: 3,
    });

    expect(sleep.mock.calls).toEqual([[100], [200]]);
  });

  it("rejects stale or malformed issuance timestamps instead of presenting them as fresh evidence", async () => {
    const fetcher = vi.fn<typeof fetch>((input) =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            urlFromFetchInput(input).searchParams.has("after")
              ? []
              : [
                  {
                    id: "expired",
                    not_before: "2025-01-01T00:00:00Z",
                    not_after: "2026-01-01T00:00:00Z",
                    dns_names: ["old.invalid"],
                  },
                  {
                    id: "malformed",
                    not_before: "not-a-date",
                    not_after: "2026-09-01T00:00:00Z",
                    dns_names: ["bad.invalid"],
                  },
                ],
          ),
        ),
      ),
    );
    const client = createPrimaryCtClient({
      fetcher,
      now: () => NOW,
      sleep: () => Promise.resolve(),
      minIntervalMs: 0,
    });

    const result = await client.query("old.invalid");

    expect(result).toMatchObject({ status: "complete", issuances: [] });
    expect(result.rejectedIssuances).toBe(2);
  });

  it("rejects an oversized chunked response before buffering the full body", async () => {
    const body = trackedOversizedResponse(1_048_577, "[]");
    const client = createPrimaryCtClient({
      fetcher: () => Promise.resolve(body.response),
      now: () => NOW,
      sleep: () => Promise.resolve(),
      minIntervalMs: 0,
      maxRetries: 2,
    });

    await expect(client.query("large.invalid")).resolves.toMatchObject({
      status: "unavailable",
      reason: "response-too-large",
    });
    expect(body.pulls()).toBe(1);
  });
});

describe("bounded CT candidate queries", () => {
  it("limits concurrent CT requests and returns a cursor for cron continuation", async () => {
    let active = 0;
    let maximum = 0;
    const client = {
      query: vi.fn((candidate: string) => {
        active += 1;
        maximum = Math.max(maximum, active);
        return Promise.resolve({
          status: "complete" as const,
          candidate,
          issuances: [],
          rejectedIssuances: 0,
          retryAfterMs: null,
          reason: null,
        }).then((result) => {
          active -= 1;
          return result;
        });
      }),
    };

    const result = await queryCtCandidates(client, ["a.invalid", "b.invalid", "c.invalid"], {
      concurrency: 2,
      maxQueries: 2,
      startAt: 0,
    });

    expect(maximum).toBeLessThanOrEqual(2);
    expect(client.query).toHaveBeenCalledTimes(2);
    expect(result.nextStartAt).toBe(2);
  });

  it("moves past a page-limited candidate without accepting partial results", async () => {
    const client = {
      query: async (candidate: string) => ({
        status: "unavailable" as const,
        candidate,
        issuances: [],
        rejectedIssuances: 0,
        retryAfterMs: null,
        reason: "page-limit" as const,
      }),
    };
    const names = ["a.invalid", "b.invalid"];
    const first = await queryCtCandidates(client, names, { maxQueries: 1, startAt: 0 });
    expect(first.nextStartAt).toBe(1);
    const second = await queryCtCandidates(client, names, {
      maxQueries: 1,
      startAt: first.nextStartAt,
    });
    expect(second.results[0]?.candidate).toBe("b.invalid");
    expect(second.exhausted).toBe(true);
  });

  it("does not advance nextStartAt past an unavailable 429 rate-limited candidate", async () => {
    const client = {
      query: vi.fn((candidate: string) =>
        Promise.resolve(
          candidate === "b.invalid"
            ? {
                status: "unavailable" as const,
                candidate,
                issuances: [],
                rejectedIssuances: 0,
                retryAfterMs: 5_000,
                reason: "rate-limited" as const,
              }
            : {
                status: "complete" as const,
                candidate,
                issuances: [],
                rejectedIssuances: 0,
                retryAfterMs: null,
                reason: null,
              },
        ),
      ),
    };

    const result = await queryCtCandidates(client, ["a.invalid", "b.invalid", "c.invalid"], {
      concurrency: 1,
      maxQueries: 3,
      startAt: 0,
    });

    expect(result.nextStartAt).toBe(1);
    expect(result.exhausted).toBe(false);
    expect(result.stalledCandidate).toEqual({ candidate: "b.invalid", reason: "rate-limited" });
    expect(result.skippedCandidates).toEqual([]);
  });

  it("advances past a candidate with an oversized or malformed response so later candidates are checked", async () => {
    const oversizedBody = trackedOversizedResponse(1_048_577, "[]");
    const fetcher = vi.fn<typeof fetch>((input) => {
      const domain = urlFromFetchInput(input).searchParams.get("domain");
      if (domain === "b.invalid") {
        return Promise.resolve(oversizedBody.response);
      }
      if (domain === "c.invalid") {
        return Promise.resolve(new Response("{not-json", { status: 200 }));
      }
      return Promise.resolve(new Response("[]", { status: 200 }));
    });
    const client = createPrimaryCtClient({
      fetcher,
      now: () => NOW,
      sleep: () => Promise.resolve(),
      minIntervalMs: 0,
      maxRetries: 2,
    });
    const names = ["a.invalid", "b.invalid", "c.invalid", "d.invalid"];

    const first = await queryCtCandidates(client, names, { maxQueries: 2, startAt: 0 });
    expect(first.nextStartAt).toBe(2);
    expect(first.exhausted).toBe(false);
    expect(first.stalledCandidate).toBeNull();
    expect(first.skippedCandidates).toEqual([
      { candidate: "b.invalid", reason: "response-too-large" },
    ]);

    const second = await queryCtCandidates(client, names, {
      maxQueries: 2,
      startAt: first.nextStartAt,
    });
    expect(second.results.map(({ candidate }) => candidate)).toEqual(["c.invalid", "d.invalid"]);
    expect(second.exhausted).toBe(true);
    expect(second.skippedCandidates).toEqual([
      { candidate: "c.invalid", reason: "invalid-response" },
    ]);
    // An oversized response is deterministic per candidate and must not trigger provider retries.
    expect(fetcher).toHaveBeenCalledTimes(4);

    const invalidResult = await queryCtCandidates(client, ["bad candidate", "d.invalid"], {
      maxQueries: 2,
      startAt: 0,
    });
    expect(invalidResult.nextStartAt).toBe(2);
    expect(invalidResult.exhausted).toBe(true);
    expect(invalidResult.skippedCandidates).toEqual([
      { candidate: "bad candidate", reason: "invalid-candidate" },
    ]);
  });
});

describe("community CT supplement", () => {
  const observedRow = {
    common_name: "examp1e.invalid",
    id: 7,
    issuer_ca_id: 12,
    issuer_name: "Synthetic issuer",
    name_value: "examp1e.invalid\n*.examp1e.invalid",
    not_after: "2026-09-20T11:00:00Z",
    not_before: "2026-08-01T11:00:00Z",
    result_count: 1,
    serial_number: "synthetic-serial",
  };

  function supplementFrom(body: unknown, now = NOW, maxAgeMs = 60 * 60 * 1000) {
    const cache = {
      get: vi.fn(() => Promise.resolve(null)),
      put: vi.fn(() => Promise.resolve()),
    };
    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(new Response(JSON.stringify(body))));
    return {
      cache,
      fetcher,
      result: refreshCommunitySupplement({
        trigger: "cron",
        search: "example.invalid",
        endpoint: "https://community.invalid/search",
        cache,
        fetcher,
        now: () => now,
        maxAgeMs,
      }),
    };
  }

  it("accepts the captured row shape for this fetch without deriving observation from validity", async () => {
    const { cache, result } = supplementFrom([observedRow]);

    await expect(result).resolves.toMatchObject({
      status: "fresh",
      observedAt: "2026-08-20T12:00:00.000Z",
      issuances: [
        {
          id: "community-7",
          dnsNames: ["examp1e.invalid", "examp1e.invalid"],
          observedAt: "2026-08-20T12:00:00.000Z",
          notBefore: "2026-08-01T11:00:00.000Z",
        },
      ],
    });
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("preserves support for a nonempty string ID", async () => {
    const { result } = supplementFrom([{ ...observedRow, id: "issuance-7" }]);
    await expect(result).resolves.toMatchObject({
      status: "fresh",
      issuances: [{ id: "community-issuance-7" }],
    });
  });

  it.each(["id", "name_value", "not_before", "not_after"])(
    "rejects an observed row missing %s",
    async (field) => {
      const row: Record<string, unknown> = { ...observedRow };
      delete row[field];
      const { cache, result } = supplementFrom([row]);
      await expect(result).resolves.toMatchObject({
        status: "unavailable",
        reason: "invalid-response",
      });
      expect(cache.put).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["id", { id: null }],
    ["name_value", { name_value: ["examp1e.invalid"] }],
    ["not_before", { not_before: 123 }],
    ["not_after", { not_after: null }],
    ["entry_timestamp", { entry_timestamp: 123 }],
  ])("rejects wrong type for %s", async (_field, change) => {
    if (typeof change !== "object" || change === null) throw new Error("Invalid test case.");
    const { result } = supplementFrom([{ ...observedRow, ...change }]);
    await expect(result).resolves.toMatchObject({
      status: "unavailable",
      reason: "invalid-response",
    });
  });

  it("accepts an empty search without inventing findings and rejects an oversized array", async () => {
    const empty = supplementFrom([]);
    await expect(empty.result).resolves.toMatchObject({ status: "fresh", issuances: [] });
    const oversized = supplementFrom(Array.from({ length: 1001 }, () => observedRow));
    await expect(oversized.result).resolves.toMatchObject({
      status: "unavailable",
      reason: "invalid-response",
    });
    expect(oversized.cache.put).not.toHaveBeenCalled();
  });

  it("does not reuse an untimestamped row on a later run and rejects stale or future timestamps", async () => {
    const cacheValue = {
      observedAt: "2026-08-20T12:00:00.000Z",
      issuances: [{ ...observedRow, observedAt: "2026-08-20T12:00:00.000Z" }],
    };
    const cache = {
      get: vi.fn(() => Promise.resolve(cacheValue as never)),
      put: vi.fn(() => Promise.resolve()),
    };
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(JSON.stringify([observedRow]))),
    );
    await refreshCommunitySupplement({
      trigger: "cron",
      search: "example.invalid",
      endpoint: "https://community.invalid/search",
      cache,
      fetcher,
      now: () => NOW + 1000,
    });
    expect(fetcher).toHaveBeenCalledOnce();

    for (const entry_timestamp of ["2026-08-20T10:59:00Z", "2026-08-20T12:06:00Z"]) {
      const { result } = supplementFrom([{ ...observedRow, entry_timestamp }]);
      await expect(result).resolves.toMatchObject({ status: "fresh", issuances: [] });
    }
  });

  it("passes the observed supplement through the cron product result with synthetic names", async () => {
    const primary = {
      query: vi.fn((candidate: string) =>
        Promise.resolve({
          status: "complete" as const,
          candidate,
          issuances: [],
          rejectedIssuances: 0,
          retryAfterMs: null,
          reason: null,
        }),
      ),
    };
    const result = await runLookalikeCron({
      trigger: "cron",
      domain: "example.invalid",
      candidates: ["examp1e.invalid"],
      primary,
      community: {
        endpoint: "https://community.invalid/search",
        cache: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
        fetcher: () => Promise.resolve(new Response(JSON.stringify([observedRow]))),
      },
      now: () => NOW,
    });

    expect(result.community).toMatchObject({ status: "fresh", issuances: [{ id: "community-7" }] });
    expect(result.findings).toMatchObject([
      {
        source: "community",
        candidates: ["examp1e.invalid"],
        issuance: { observedAt: "2026-08-20T12:00:00.000Z" },
      },
    ]);
  });
  it("is cron-only and caches fresh structured results", async () => {
    const cache = {
      get: vi.fn(() => Promise.resolve(null)),
      put: vi.fn(() => Promise.resolve()),
    };
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          JSON.stringify([
            {
              id: 7,
              name_value: "examp1e.invalid",
              entry_timestamp: "2026-08-20T11:59:00Z",
              not_before: "2026-08-20T11:00:00Z",
              not_after: "2026-09-20T11:00:00Z",
              serial_number: "serial-7",
            },
          ]),
        ),
      ),
    );

    const result = await refreshCommunitySupplement({
      trigger: "cron",
      search: "example.invalid",
      endpoint: "https://community.invalid/search",
      cache,
      fetcher,
      now: () => NOW,
      maxAgeMs: 60 * 60 * 1000,
    });

    expect(result.status).toBe("fresh");
    expect(result.issuances).toHaveLength(1);
    expect(result.issuances[0]?.certSha256).toBeNull();
    expect(cache.put).toHaveBeenCalledOnce();

    await expect(
      refreshCommunitySupplement({
        trigger: "request",
        search: "example.invalid",
        endpoint: "https://community.invalid/search",
        cache,
        fetcher,
        now: () => NOW,
      }),
    ).rejects.toThrow("cron");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("caches retained timestamped rows when an untimestamped row is discarded", async () => {
    const { cache, result } = supplementFrom([
      { ...observedRow, id: 1, not_after: "2026-08-19T11:00:00Z" },
      { ...observedRow, id: 2, entry_timestamp: "2026-08-20T11:59:00Z" },
    ]);

    await expect(result).resolves.toMatchObject({
      status: "fresh",
      issuances: [{ id: "community-2" }],
    });
    expect(cache.put).toHaveBeenCalledOnce();
  });

  it("rejects an oversized chunked supplement before buffering the full body", async () => {
    const cache = {
      get: vi.fn(() => Promise.resolve(null)),
      put: vi.fn(() => Promise.resolve()),
    };

    const body = trackedOversizedResponse(1_048_577, "[]");
    const result = await refreshCommunitySupplement({
      trigger: "cron",
      search: "example.invalid",
      endpoint: "https://community.invalid/search",
      cache,
      fetcher: () => Promise.resolve(body.response),
      now: () => NOW,
    });

    expect(result).toMatchObject({
      status: "unavailable",
      reason: "provider-error",
    });
    expect(cache.put).not.toHaveBeenCalled();
    expect(body.pulls()).toBe(1);
  });

  it("queries crt.sh with brand wildcard, exclude=expired, deduplicate=Y, and handles null entry_timestamp", async () => {
    const requestedUrls: URL[] = [];
    const fetcher = vi.fn<typeof fetch>((input) => {
      requestedUrls.push(urlFromFetchInput(input));
      return Promise.resolve(
        new Response(
          JSON.stringify([
            {
              ...observedRow,
              id: 8,
              entry_timestamp: null,
            },
          ]),
        ),
      );
    });

    const primary = {
      query: vi.fn((candidate: string) =>
        Promise.resolve({
          status: "complete" as const,
          candidate,
          issuances: [],
          rejectedIssuances: 0,
          retryAfterMs: null,
          reason: null,
        }),
      ),
    };
    const result = await runLookalikeCron({
      trigger: "cron",
      domain: "example.invalid",
      candidates: ["examp1e.invalid"],
      primary,
      community: {
        endpoint: "https://community.invalid/",
        cache: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
        fetcher,
      },
      now: () => NOW,
    });

    expect(requestedUrls[0]?.searchParams.get("q")).toBe("%example%");
    expect(requestedUrls[0]?.searchParams.get("exclude")).toBe("expired");
    expect(requestedUrls[0]?.searchParams.get("deduplicate")).toBe("Y");
    expect(result.community?.status).toBe("fresh");
    expect(result.community?.issuances).toHaveLength(1);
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

describe("dedupe, dismissal, and cron-only orchestration", () => {
  it("normalizes candidate case when reading durable dismissal keys", async () => {
    let stored: unknown = null;
    const kv: DismissalKvNamespace = {
      get<T>(): Promise<T | null> {
        return Promise.resolve(stored as T | null);
      },
      put(_key: string, value: string): Promise<void> {
        stored = JSON.parse(value) as unknown;
        return Promise.resolve();
      },
    };
    const store = new KvLookalikeDismissalStore(kv);
    const dismissal = {
      tenantId: "tenant-a",
      candidate: "Example.INVALID",
      issuanceId: "issuance-1",
      reason: "reviewed",
      dismissedAt: "2026-08-20T12:00:00.000Z",
    };

    await store.dismiss(dismissal);

    await expect(
      store.isDismissed({
        tenantId: "tenant-a",
        candidate: "example.invalid",
        issuanceId: "issuance-1",
      }),
    ).resolves.toBe(true);
    expect(dismissalKey(dismissal)).toBe(
      dismissalKey({ ...dismissal, candidate: "example.invalid" }),
    );
  });

  it("deduplicates one certificate returned for several candidates", () => {
    const issuance: CtIssuance = {
      id: "issuance-1",
      tbsSha256: "same-certificate",
      certSha256: null,
      dnsNames: ["a.invalid"],
      notBefore: "2026-08-20T11:00:00.000Z",
      notAfter: "2026-09-20T11:00:00.000Z",
      observedAt: "2026-08-20T12:00:00.000Z",
    };
    const findings = deduplicateLookalikeFindings([
      {
        candidate: "a.invalid",
        techniques: ["omission"],
        issuance,
        source: "primary",
      },
      {
        candidate: "b.invalid",
        techniques: ["insertion"],
        issuance,
        source: "primary",
      },
    ]);

    expect(findings).toHaveLength(1);
    expect(findings[0]?.candidates).toEqual(["a.invalid", "b.invalid"]);
    expect(findings[0]?.techniques).toEqual(["insertion", "omission"]);
  });

  it("filters durable dismissals and performs no candidate-domain probe", async () => {
    const dismissed = new Set(["a.invalid|issuance-1"]);
    const store: LookalikeDismissalStore = {
      isDismissed: vi.fn(({ candidate, issuanceId }: { candidate: string; issuanceId: string }) =>
        Promise.resolve(dismissed.has(`${candidate}|${issuanceId}`)),
      ),
      dismiss: vi.fn(() => Promise.resolve()),
    };
    const fetcher = vi.fn<typeof fetch>((input) => {
      const url = urlFromFetchInput(input);
      expect(url.hostname).toBe("api.certspotter.com");
      return Promise.resolve(
        new Response(
          JSON.stringify(
            url.searchParams.has("after")
              ? []
              : [
                  {
                    id: "issuance-1",
                    tbs_sha256: "tbs-1",
                    dns_names: [url.searchParams.get("domain") ?? ""],
                    not_before: "2026-08-20T11:00:00Z",
                    not_after: "2026-09-20T11:00:00Z",
                  },
                ],
          ),
        ),
      );
    });

    const result = await runLookalikeCron({
      domain: "example.invalid",
      trigger: "cron",
      primary: createPrimaryCtClient({
        fetcher,
        now: () => NOW,
        sleep: () => Promise.resolve(),
        minIntervalMs: 0,
      }),
      candidates: ["a.invalid", "b.invalid"],
      dismissalStore: store,
      maxQueries: 2,
      concurrency: 2,
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.candidates).toEqual(["b.invalid"]);
    expect(
      fetcher.mock.calls.every(([input]) => urlFromFetchInput(input).hostname !== "a.invalid"),
    ).toBe(true);
  });
});
