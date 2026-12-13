import { describe, expect, it, vi } from "vitest";

import { createRdapAbuseContactLookup } from "../../../src/features/incidents";

describe("incident RDAP abuse contact lookup", () => {
  it("keeps the default global fetch receiver without making a live request", async () => {
    const originalFetch = globalThis.fetch;
    const fetcher = vi
      .fn(function (this: typeof globalThis, input: RequestInfo | URL) {
        expect(this).toBe(globalThis);
        return Promise.resolve(
          String(input) === "https://data.iana.org/rdap/ipv4.json"
            ? Response.json({
                services: [[["192.0.2.0/24"], ["https://rir.example.invalid/"]]],
              })
            : Response.json({ entities: [] }),
        );
      })
      .mockName("receiver-sensitive-global-fetch");
    globalThis.fetch = fetcher as typeof fetch;

    try {
      await expect(createRdapAbuseContactLookup().lookup("192.0.2.10")).resolves.toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("uses the IANA IP bootstrap and returns only an abuse-role email", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          services: [[["192.0.2.0/24"], ["https://rir.example.invalid/"]]],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          objectClassName: "ip network",
          entities: [
            {
              roles: ["technical"],
              vcardArray: ["vcard", [["email", {}, "text", "tech@example.invalid"]]],
            },
            {
              roles: ["abuse"],
              vcardArray: ["vcard", [["email", {}, "text", "abuse@example.invalid"]]],
            },
          ],
        }),
      );

    await expect(createRdapAbuseContactLookup(fetcher).lookup("192.0.2.10")).resolves.toEqual({
      email: "abuse@example.invalid",
      rdapUrl: "https://rir.example.invalid/ip/192.0.2.10",
      role: "abuse",
    });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      "https://data.iana.org/rdap/ipv4.json",
      "https://rir.example.invalid/ip/192.0.2.10",
    ]);
  });

  it("fails closed on an oversized authoritative response", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          services: [[["2001:db8::/32"], ["https://rir.example.invalid/"]]],
        }),
      )
      .mockResolvedValueOnce(
        new Response("{}", {
          headers: { "content-length": String(512 * 1024 + 1) },
        }),
      );
    await expect(createRdapAbuseContactLookup(fetcher).lookup("2001:db8::1")).rejects.toThrow(
      "exceeds byte limit",
    );
  });

  it("stops reading a chunked response as soon as the byte limit is crossed", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({ done: false, value: new Uint8Array(300 * 1024) })
      .mockResolvedValueOnce({ done: false, value: new Uint8Array(300 * 1024) })
      .mockRejectedValue(new Error("unbounded-read"));
    const cancel = vi.fn().mockResolvedValue(undefined);
    const response = new Response("{}");
    if (response.body === null) throw new Error("expected response body");
    vi.spyOn(response.body, "getReader").mockReturnValue({
      read,
      cancel,
      releaseLock: vi.fn(),
    } as never);
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          services: [[["192.0.2.0/24"], ["https://rir.example.invalid/"]]],
        }),
      )
      .mockResolvedValueOnce(response);

    await expect(createRdapAbuseContactLookup(fetcher).lookup("192.0.2.10")).rejects.toThrow(
      "exceeds byte limit",
    );
    expect(read).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("bounds nested RDAP entity traversal", async () => {
    const depth = 6_000;
    const nested = `${'{"entities":['.repeat(depth)}{"roles":["abuse"],"vcardArray":["vcard",[["email",{},"text","too-deep@example.invalid"]]]}${"]}".repeat(depth)}`;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          services: [[["192.0.2.0/24"], ["https://rir.example.invalid/"]]],
        }),
      )
      .mockResolvedValueOnce(new Response(nested));

    await expect(createRdapAbuseContactLookup(fetcher).lookup("192.0.2.10")).resolves.toBeNull();
  });

  it("passes an AbortSignal timeout and rejects unsafe RDAP bootstrap URLs", async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      if (new URL(String(url)).pathname === "/rdap/ipv4.json") {
        return Response.json({
          services: [
            [
              ["192.0.2.0/24"],
              [
                "https://127.0.0.1/",
                "https://localhost/",
                "https://user:pass@rir.example.invalid/",
                "https://rir.example.invalid:8443/",
              ],
            ],
          ],
        });
      }
      throw new Error("should not fetch unsafe bootstrap URL");
    });

    await expect(createRdapAbuseContactLookup(fetcher).lookup("192.0.2.10")).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });
});
