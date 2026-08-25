import { describe, expect, it, vi } from "vitest";

import {
  createResolver,
  DnsResolutionError,
  DohResolver,
  ResolverConfigurationError,
} from "../../src/shared/resolver";

const endpoints = {
  primaryEndpoint: "https://primary.resolver.invalid/dns-query?source=assessment",
  secondaryEndpoint: "https://secondary.resolver.invalid/dns-query",
};

describe("DoH resolver", () => {
  it("permits insecure HTTP only for explicitly enabled loopback endpoints", () => {
    expect(() =>
      createResolver({
        primaryEndpoint: "http://127.0.0.1:8791/dns-query",
        secondaryEndpoint: "http://localhost:8791/dns-query",
      }),
    ).toThrow(ResolverConfigurationError);

    expect(() =>
      createResolver({
        primaryEndpoint: "http://resolver.example.invalid/dns-query",
        secondaryEndpoint: "http://127.0.0.1:8791/dns-query",
        allowInsecureLoopback: true,
      }),
    ).toThrow(ResolverConfigurationError);

    expect(() =>
      createResolver({
        primaryEndpoint: "http://127.0.0.1:8791/dns-query",
        secondaryEndpoint: "http://[::1]:8791/dns-query",
        allowInsecureLoopback: true,
      }),
    ).not.toThrow();

    expect(() => createResolver(endpoints)).not.toThrow();
  });

  it("sends a JSON request with normalized name, flags, and selected resolver", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        Status: 0,
        RD: true,
        Question: [{ name: "example.invalid.", type: 16 }],
        Answer: [
          {
            name: "example.invalid.",
            type: 16,
            TTL: 300,
            data: '"v=example"',
          },
        ],
      }),
    );
    const resolver = createResolver({ ...endpoints, fetch: fetcher });

    const response = await resolver.query("Example.Invalid.", "TXT", {
      dnssec: true,
      checkingDisabled: true,
      resolver: "secondary",
    });

    expect(response).toEqual({
      transport: "json",
      resolver: "secondary",
      message: {
        Status: 0,
        RD: true,
        Question: [{ name: "example.invalid.", type: 16 }],
        Answer: [
          {
            name: "example.invalid.",
            type: 16,
            TTL: 300,
            data: '"v=example"',
          },
        ],
      },
    });
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBeInstanceOf(URL);
    expect((url as URL).toString()).toBe(
      "https://secondary.resolver.invalid/dns-query?name=example.invalid&type=TXT&do=1&cd=1",
    );
    expect(init).toMatchObject({
      method: "GET",
      headers: { Accept: "application/dns-json" },
    });
  });

  it("creates an RFC 8484 wire query with CD and EDNS DO flags", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(new Uint8Array([0, 0, 0x81, 0x80])));
    const resolver = createResolver({ ...endpoints, fetch: fetcher });

    const response = await resolver.query("example.invalid", "DNSKEY", {
      transport: "wire",
      dnssec: true,
      checkingDisabled: true,
    });

    expect(response.transport).toBe("wire");
    expect(response.resolver).toBe("primary");
    const [, init] = fetcher.mock.calls[0] ?? [];
    expect(init).toMatchObject({
      method: "POST",
      headers: {
        Accept: "application/dns-message",
        "Content-Type": "application/dns-message",
      },
    });
    const bytes = new Uint8Array(init?.body as ArrayBuffer);
    const view = new DataView(bytes.buffer);
    expect(view.getUint16(0)).toBe(0);
    expect(view.getUint16(2)).toBe(0x0110);
    expect(view.getUint16(4)).toBe(1);
    expect(view.getUint16(10)).toBe(1);
    expect(bytes.slice(12, 29)).toEqual(
      new Uint8Array([
        7,
        ...new TextEncoder().encode("example"),
        7,
        ...new TextEncoder().encode("invalid"),
        0,
      ]),
    );
    expect(view.getUint16(29)).toBe(48);
    expect(view.getUint16(31)).toBe(1);
    expect(view.getUint16(34)).toBe(41);
    expect(view.getUint32(38)).toBe(0x00008000);
  });

  it("uses Google's RFC 8484 endpoint for wire queries configured with its JSON API", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(new Uint8Array([0, 0, 0x81, 0x80])));
    const resolver = createResolver({
      ...endpoints,
      primaryEndpoint:
        "https://dns.google/resolve?source=assessment&name=stale.invalid&type=A&do=0&cd=0",
      fetch: fetcher,
    });

    await resolver.query("example.invalid", "DNSKEY", {
      transport: "wire",
      dnssec: true,
    });

    const [url] = fetcher.mock.calls[0] ?? [];
    expect(url).toBeInstanceOf(URL);
    expect((url as URL).toString()).toBe("https://dns.google/dns-query?source=assessment");
  });

  it.each([
    [47, "NSEC"],
    [99, "SPF"],
  ] as const)("uses DNS type code %i for %s wire queries", async (code, type) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    const resolver = createResolver({ ...endpoints, fetch: fetcher });

    await resolver.query("example.invalid", type, { transport: "wire" });

    const [, init] = fetcher.mock.calls[0] ?? [];
    const bytes = new Uint8Array(init?.body as ArrayBuffer);
    expect(new DataView(bytes.buffer).getUint16(29)).toBe(code);
  });

  it("coalesces identical in-flight queries and releases the key after settlement", async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    const fetcher = vi.fn<typeof fetch>(() => {
      if (fetcher.mock.calls.length > 1) {
        return Promise.resolve(jsonResponse({ Status: 0 }));
      }
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    });
    const resolver = createResolver({ ...endpoints, fetch: fetcher });

    const first = resolver.query("example.invalid", "A");
    const second = resolver.query("EXAMPLE.invalid.", "A");
    await vi.waitFor(() => {
      expect(fetcher).toHaveBeenCalledOnce();
    });
    expect(first).toBe(second);
    resolveFetch?.(jsonResponse({ Status: 0 }));
    await expect(first).resolves.toMatchObject({ transport: "json" });

    await resolver.query("example.invalid", "A");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("keeps simultaneous DNS fetches within the configured pool", async () => {
    let active = 0;
    let maxActive = 0;
    const fetcher = vi.fn<typeof fetch>(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return jsonResponse({ Status: 0 });
    });
    const resolver = createResolver({
      ...endpoints,
      concurrency: 2,
      fetch: fetcher,
    });

    await Promise.all(
      Array.from({ length: 12 }, (_value, index) =>
        resolver.query(`name-${String(index)}.invalid`, "A"),
      ),
    );

    expect(maxActive).toBe(2);
    expect(fetcher).toHaveBeenCalledTimes(12);
  });

  it("retries timeout, network, and retryable HTTP failures but not other 4xx responses", async () => {
    const retryableFetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("network failed"))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(jsonResponse({ Status: 0 }));
    const resolver = createResolver({
      ...endpoints,
      fetch: retryableFetcher,
      retries: 2,
    });

    await expect(resolver.query("example.invalid", "A")).resolves.toMatchObject({
      transport: "json",
    });
    expect(retryableFetcher).toHaveBeenCalledTimes(3);

    const clientErrorFetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 400 }));
    const noRetry = createResolver({
      ...endpoints,
      fetch: clientErrorFetcher,
      retries: 3,
    });
    await expect(noRetry.query("example.invalid", "A")).rejects.toThrow(DnsResolutionError);
    expect(clientErrorFetcher).toHaveBeenCalledOnce();
  });

  it("times out one slow query while another slot continues independently", async () => {
    const fetcher = vi.fn<typeof fetch>((input, init) => {
      if (!(input instanceof URL)) {
        throw new Error("resolver must issue URL requests");
      }
      const url = input;
      if (url.searchParams.get("name") === "slow.invalid") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }
      return Promise.resolve(jsonResponse({ Status: 0 }));
    });
    const resolver = createResolver({
      ...endpoints,
      concurrency: 2,
      timeoutMs: 5,
      retries: 0,
      fetch: fetcher,
    });

    const slow = resolver.query("slow.invalid", "A");
    await expect(resolver.query("fast.invalid", "A")).resolves.toMatchObject({
      transport: "json",
    });
    await expect(slow).rejects.toThrow("timed out");
  });

  it("rejects malformed names, endpoints, and unsafe configuration", async () => {
    expect(
      () =>
        new DohResolver({
          ...endpoints,
          primaryEndpoint: "http://resolver.invalid/dns-query",
        }),
    ).toThrow(ResolverConfigurationError);
    expect(() => new DohResolver({ ...endpoints, concurrency: 7 })).toThrow(
      ResolverConfigurationError,
    );
    const resolver = createResolver({
      ...endpoints,
      fetch: vi.fn<typeof fetch>(),
    });
    await expect(resolver.query("bad..name", "A")).rejects.toThrow(DnsResolutionError);
  });
});

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/dns-json" },
  });
}
