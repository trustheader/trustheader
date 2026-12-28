import { describe, expect, it, vi } from "vitest";
import {
  buildPublicSuffixIndex,
  decodePublicSuffixIndex,
} from "../../src/assessment/checks/dmarc/public-suffix";
import {
  createRdapClient,
  IANA_DNS_BOOTSTRAP_URL,
  RDAP_TLD_OVERRIDES,
  RdapNoServicePublishedError,
} from "../../src/domains/rdap";

describe("RDAP client", () => {
  it.each([
    ["mail.example.co.uk", "example.co.uk"],
    ["mail.owner.branch.ck", "owner.branch.ck"],
    ["mail.www.ck", "www.ck"],
  ])("queries the PSL registrable apex for %s", async (domain, apex) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ services: [[[""], ["https://registry.example.invalid/"]]] }))
      .mockResolvedValueOnce(json({ objectClassName: "domain" }));
    const index = decodePublicSuffixIndex(buildPublicSuffixIndex("co.uk\n*.ck\n!www.ck\n"));
    const options = {
      fetch: fetcher,
      loadPublicSuffixIndex: async () => index,
    };
    await createRdapClient(options).lookup(domain);
    expect(fetcher.mock.calls[1]?.[0]).toBe(`https://registry.example.invalid/domain/${apex}`);
  });

  it("fails closed before network when the configured PSL loader fails", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const options = {
      fetch: fetcher,
      loadPublicSuffixIndex: async () => {
        throw new Error("private");
      },
    };
    await expect(createRdapClient(options).lookup("mail.example.co.uk")).rejects.toThrow(
      "Public suffix index is unavailable",
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([400, 403, 404, 429, 503])(
    "classifies HTTP %i without retrying permanent responses",
    async (status) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(json({ services: [[[""], ["https://registry.example.invalid/"]]] }))
        .mockImplementation(async () => new Response("private upstream body", { status }));
      const sleep = vi.fn(async () => undefined);
      await expect(
        createRdapClient({ fetch: fetcher, sleep }).lookup("example.invalid"),
      ).rejects.toMatchObject({
        responseClass:
          status === 404
            ? "not-found"
            : status === 429 || status >= 500
              ? "transient"
              : "permanent",
        status,
      });
      expect(fetcher).toHaveBeenCalledTimes(status === 429 || status >= 500 ? 4 : 2);
    },
  );
  it("emits only bounded response metadata, never domain, URL, body or exception text", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(json({ services: [[[""], ["https://registry.example.invalid/"]]] }))
        .mockResolvedValueOnce(new Response("secret-token-and-body", { status: 400 }));
      const options = {
        fetch: fetcher,
        loadPublicSuffixIndex: async () =>
          decodePublicSuffixIndex(buildPublicSuffixIndex("invalid\n")),
      };
      await expect(createRdapClient(options).lookup("mail.example.invalid")).rejects.toThrow();
      expect(log).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify({
          event: "rdap-lookup",
          responseClass: "permanent",
          targetType: "parent-registration",
          httpStatus: 400,
          registrableTld: "invalid",
          lookupKind: "registration",
        }),
      );
    } finally {
      log.mockRestore();
    }
  });

  it.each(["public-suffix", "bootstrap", "cache"] as const)(
    "identifies the %s stage without claiming a registration HTTP observation",
    async (stage) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        const fetcher = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            stage === "bootstrap"
              ? new Response("private", { status: 400 })
              : json({
                  services: [[[""], ["https://registry.example.invalid/"]]],
                }),
          )
          .mockResolvedValueOnce(json({ objectClassName: "domain" }));
        const client = createRdapClient({
          fetch: fetcher,
          loadPublicSuffixIndex: async () => {
            if (stage === "public-suffix") throw new Error("private-error");
            return decodePublicSuffixIndex(buildPublicSuffixIndex("invalid\n"));
          },
          ...(stage === "cache"
            ? {
                cache: {
                  match: async (key: RequestInfo | URL) =>
                    cacheKey(key) === IANA_DNS_BOOTSTRAP_URL
                      ? undefined
                      : json({
                          expiryAt: null,
                          lockCodes: [],
                          nameservers: [],
                          registrantHandle: null,
                          delegationSigned: null,
                        }),
                  put: async () => undefined,
                },
              }
            : {}),
        });
        if (stage === "cache") await client.lookup("mail.example.invalid");
        else await expect(client.lookup("mail.example.invalid")).rejects.toThrow();
        expect(log).toHaveBeenCalledExactlyOnceWith(
          JSON.stringify({
            event: "rdap-lookup",
            responseClass:
              stage === "public-suffix"
                ? "unavailable"
                : stage === "bootstrap"
                  ? "permanent"
                  : "success",
            targetType: stage === "public-suffix" ? "unresolved" : "parent-registration",
            httpStatus: stage === "bootstrap" ? 400 : null,
            registrableTld: "invalid",
            lookupKind: stage,
          }),
        );
        if (stage === "cache") expect(fetcher).toHaveBeenCalledTimes(1);
      } finally {
        log.mockRestore();
      }
    },
  );

  it("shares the parent cache between monitored subdomains with authoritative PSL enabled", async () => {
    const entries = new Map<string, Response>();
    const cache = {
      match: async (request: RequestInfo | URL) => entries.get(cacheKey(request))?.clone(),
      put: async (request: RequestInfo | URL, response: Response) => {
        entries.set(cacheKey(request), response.clone());
      },
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ services: [[[""], ["https://registry.example.invalid/"]]] }))
      .mockResolvedValueOnce(json({ objectClassName: "domain" }));
    const client = createRdapClient({
      fetch: fetcher,
      cache,
      loadPublicSuffixIndex: async () => decodePublicSuffixIndex(buildPublicSuffixIndex("co.uk\n")),
    });
    await client.lookup("one.example.co.uk");
    await client.lookup("two.example.co.uk");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect([...entries.keys()]).toEqual([
      IANA_DNS_BOOTSTRAP_URL,
      "https://registry.example.invalid/domain/example.co.uk",
    ]);
  });

  it("uses the IANA longest-label bootstrap match and projects only registration state", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({
          services: [[["com"], ["https://registry.example.invalid/rdap/"]]],
        }),
      )
      .mockResolvedValueOnce(
        json({
          objectClassName: "domain",
          status: ["clientTransferProhibited", "serverUpdateProhibited"],
          nameservers: [{ ldhName: "NS2.EXAMPLE.INVALID." }, { ldhName: "ns1.example.invalid" }],
          secureDNS: { delegationSigned: true },
          events: [
            { eventAction: "registration", eventDate: "2026-07-15T12:30:00Z" },
            { eventAction: "expiration", eventDate: "2030-01-01T00:00:00Z" },
          ],
          entities: [{ roles: ["registrant"], handle: "opaque-handle" }],
        }),
      );
    const state = await createRdapClient({ fetch: fetcher }).lookup("www.example.com");
    expect(fetcher.mock.calls[0]?.[0]).toBe(IANA_DNS_BOOTSTRAP_URL);
    expect(fetcher.mock.calls[1]?.[0]).toBe(
      "https://registry.example.invalid/rdap/domain/www.example.com",
    );
    expect(state).toEqual({
      registeredAt: "2026-07-15T12:30:00.000Z",
      expiryAt: "2030-01-01T00:00:00.000Z",
      lockCodes: ["client transfer prohibited", "server update prohibited"],
      nameservers: ["ns1.example.invalid", "ns2.example.invalid"],
      registrantHandle: "opaque-handle",
      delegationSigned: true,
      rdapUrl: "https://registry.example.invalid/rdap/domain/www.example.com",
    });
  });

  it("uses the reviewed authoritative TLD override only when IANA has no matching service", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({
          services: [[["invalid"], ["https://registry.example.invalid/rdap/"]]],
        }),
      )
      .mockResolvedValueOnce(json({ objectClassName: "domain" }));

    await createRdapClient({ fetch: fetcher }).lookup("example.io");

    expect(RDAP_TLD_OVERRIDES.io).toEqual({
      baseUrl: "https://rdap.identitydigital.services/rdap/",
      reason: "The TLD is absent from the IANA DNS RDAP bootstrap registry.",
      verifiedOn: "2026-08-28",
    });
    expect(fetcher.mock.calls[1]?.[0]).toBe(
      "https://rdap.identitydigital.services/rdap/domain/example.io",
    );
  });

  it("never lets a TLD override shadow a service published by the IANA bootstrap", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({
          services: [[["io"], ["https://iana-listed.example.invalid/rdap/"]]],
        }),
      )
      .mockResolvedValueOnce(json({ objectClassName: "domain" }));

    await createRdapClient({ fetch: fetcher }).lookup("example.io");

    expect(fetcher.mock.calls[1]?.[0]).toBe(
      "https://iana-listed.example.invalid/rdap/domain/example.io",
    );
  });

  it("makes an absent bootstrap service a permanent non-retryable outcome", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
      json({
        services: [[["other"], ["https://registry.example.invalid/rdap/"]]],
      }),
    );

    await expect(createRdapClient({ fetch: fetcher }).lookup("example.invalid")).rejects.toEqual(
      new RdapNoServicePublishedError("invalid"),
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("retries a bounded registry rate limit", async () => {
    const bootstrap = json({
      services: [[["invalid"], ["https://registry.example.invalid/"]]],
    });
    const limited = new Response("slow", {
      status: 429,
      headers: { "retry-after": "1" },
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(bootstrap)
      .mockResolvedValueOnce(limited)
      .mockResolvedValueOnce(json({ objectClassName: "domain" }));
    const sleep = vi.fn(async () => undefined);
    await expect(
      createRdapClient({ fetch: fetcher, sleep }).lookup("example.invalid"),
    ).resolves.toMatchObject({ lockCodes: [] });
    expect(sleep).toHaveBeenCalledWith(1_000);
  });

  it("carries per-host Retry-After cooldown across consecutive lookups on the same client", async () => {
    const bootstrap = json({
      services: [
        [["io"], ["https://rdap.rate-limited.invalid/"]],
        [["net"], ["https://rdap.healthy.invalid/"]],
      ],
    });
    const entries = new Map<string, Response>();
    const cache = {
      match: async (request: RequestInfo | URL) => entries.get(cacheKey(request))?.clone(),
      put: async (request: RequestInfo | URL, response: Response) => {
        entries.set(cacheKey(request), response.clone());
      },
    };
    const rateLimited = () =>
      new Response("slow", {
        status: 429,
        headers: { "retry-after": "3" },
      });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(bootstrap)
      // First .io domain exhausts all 3 attempts with 429 Retry-After: 3.
      .mockResolvedValueOnce(rateLimited())
      .mockResolvedValueOnce(rateLimited())
      .mockResolvedValueOnce(rateLimited())
      // Healthy .net host does not inherit .io's cooldown.
      .mockResolvedValueOnce(json({ objectClassName: "domain" }))
      // Second .io domain waits for the recorded 3s host cooldown, then succeeds.
      .mockResolvedValueOnce(json({ objectClassName: "domain" }));
    const sleep = vi.fn(async () => undefined);
    const fixedNow = new Date("2026-12-12T12:00:00.000Z");
    const client = createRdapClient({ cache, fetch: fetcher, sleep, now: () => fixedNow });

    await expect(client.lookup("first.io")).rejects.toMatchObject({ status: 429 });
    expect(sleep).toHaveBeenCalledTimes(2);

    await expect(client.lookup("healthy.net")).resolves.toMatchObject({ lockCodes: [] });
    expect(sleep).toHaveBeenCalledTimes(2);

    await expect(client.lookup("second.io")).resolves.toMatchObject({ lockCodes: [] });
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenLastCalledWith(3_000);
  });

  it("groups domains by registry host, so TLDs run by one registry share a group", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
      json({
        services: [
          [["info"], ["https://rdap.identitydigital.services/rdap/"]],
          [["net"], ["https://registry.example.invalid/net/"]],
          [["com"], ["https://registry.example.invalid/com/"]],
        ],
      }),
    );

    await expect(
      createRdapClient({ fetch: fetcher }).groupByRegistry([
        "one.io",
        "two.com",
        "three.info",
        "four.net",
        "five.invalid",
      ]),
    ).resolves.toEqual([["one.io", "three.info"], ["two.com", "four.net"], ["five.invalid"]]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("keeps every domain in one group when the bootstrap is unavailable", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 404 }));

    await expect(
      createRdapClient({ fetch: fetcher }).groupByRegistry(["one.io", "two.com"]),
    ).resolves.toEqual([["one.io", "two.com"]]);
  });

  it.each([[[]], [["one.io"]]])("does not fetch the bootstrap to group %j", async (domains) => {
    const fetcher = vi.fn<typeof fetch>();

    await expect(createRdapClient({ fetch: fetcher }).groupByRegistry(domains)).resolves.toEqual([
      domains,
    ]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects a response above the hard byte ceiling", async () => {
    const oversized = new Response("{}", {
      headers: { "content-length": "524289" },
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({
          services: [[["invalid"], ["https://registry.example.invalid/"]]],
        }),
      )
      .mockResolvedValueOnce(oversized);

    await expect(createRdapClient({ fetch: fetcher }).lookup("example.invalid")).rejects.toThrow(
      "RDAP response exceeds byte limit",
    );
  });

  it("caches the bootstrap and validated domain state without retrying a client error", async () => {
    const entries = new Map<string, Response>();
    const cache = {
      match: async (request: RequestInfo | URL) => entries.get(cacheKey(request))?.clone(),
      put: async (request: RequestInfo | URL, response: Response) => {
        entries.set(cacheKey(request), response.clone());
      },
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ services: [[[""], ["https://registry.example.invalid/"]]] }))
      .mockResolvedValueOnce(
        json({
          objectClassName: "domain",
          secureDNS: { delegationSigned: false },
        }),
      );
    const client = createRdapClient({ cache, fetch: fetcher });

    await client.lookup("example.invalid");
    await client.lookup("example.invalid");

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(entries.get(IANA_DNS_BOOTSTRAP_URL)?.headers.get("cache-control")).toBe(
      "s-maxage=86400",
    );
    expect(
      entries
        .get("https://registry.example.invalid/domain/example.invalid")
        ?.headers.get("cache-control"),
    ).toBe("s-maxage=3600");
  });
});

function cacheKey(request: RequestInfo | URL): string {
  return request instanceof Request ? request.url : String(request);
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/rdap+json" },
  });
}
