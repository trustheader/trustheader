import { describe, expect, it, vi } from "vitest";
import {
  createRdapClient,
  IANA_DNS_BOOTSTRAP_URL,
  RDAP_TLD_OVERRIDES,
  RdapNoServicePublishedError,
} from "../../src/domains/rdap";

describe("RDAP client", () => {
  it("uses the IANA longest-label bootstrap match and projects only registration state", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({ services: [[["com"], ["https://registry.example.invalid/rdap/"]]] }),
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
        json({ services: [[["invalid"], ["https://registry.example.invalid/rdap/"]]] }),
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
        json({ services: [[["io"], ["https://iana-listed.example.invalid/rdap/"]]] }),
      )
      .mockResolvedValueOnce(json({ objectClassName: "domain" }));

    await createRdapClient({ fetch: fetcher }).lookup("example.io");

    expect(fetcher.mock.calls[1]?.[0]).toBe(
      "https://iana-listed.example.invalid/rdap/domain/example.io",
    );
  });

  it("makes an absent bootstrap service a permanent non-retryable outcome", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({ services: [[["other"], ["https://registry.example.invalid/rdap/"]]] }),
      );

    await expect(createRdapClient({ fetch: fetcher }).lookup("example.invalid")).rejects.toEqual(
      new RdapNoServicePublishedError("invalid"),
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("retries a bounded registry rate limit", async () => {
    const bootstrap = json({ services: [[["invalid"], ["https://registry.example.invalid/"]]] });
    const limited = new Response("slow", { status: 429, headers: { "retry-after": "1" } });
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

  it("rejects a response above the hard byte ceiling", async () => {
    const oversized = new Response("{}", { headers: { "content-length": "524289" } });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({ services: [[["invalid"], ["https://registry.example.invalid/"]]] }),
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
        json({ objectClassName: "domain", secureDNS: { delegationSigned: false } }),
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
