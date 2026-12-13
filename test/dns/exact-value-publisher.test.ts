import { describe, expect, it, vi } from "vitest";

import { createExactValueDnsPublisher } from "../../src/dns/exact-value-publisher";

function listPage(page: number, totalPages: number, result: unknown[]) {
  return Response.json({
    success: true,
    result,
    result_info: { page, total_pages: totalPages },
  });
}

describe("exact-value DNS publisher", () => {
  it("rejects stale provider state before an update request", async () => {
    const fetcher = vi.fn(() =>
      Promise.resolve(listPage(1, 1, [{ id: "record-id", content: '"other"' }])),
    );
    const publisher = createExactValueDnsPublisher({
      apiToken: "test-token",
      zoneId: "test-zone",
      fetch: fetcher,
    });

    await expect(
      publisher.replace("_report.example.invalid", "TXT", ["expected"], ["proposed"]),
    ).resolves.toBe("stale-current");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("uses the provider batch endpoint only after exact-current equality", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(listPage(1, 1, [{ id: "record-id", content: '"expected"' }]))
      .mockResolvedValueOnce(Response.json({ success: true, result: {} }));
    const publisher = createExactValueDnsPublisher({
      apiToken: "test-token",
      zoneId: "test-zone",
      fetch: fetcher,
    });

    await expect(
      publisher.replace("_report.example.invalid", "TXT", ["expected"], ["proposed"]),
    ).resolves.toBe("applied");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(String(fetcher.mock.calls[1]?.[0])).toContain("/dns_records/batch");
  });

  it("passes a caller deadline to every provider request in one replacement", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(listPage(1, 1, [{ id: "record-id", content: '"expected"' }]))
      .mockResolvedValueOnce(Response.json({ success: true, result: {} }));
    const signal = AbortSignal.timeout(5_000);
    const publisher = createExactValueDnsPublisher({
      apiToken: "test-token",
      zoneId: "test-zone",
      fetch: fetcher,
    });

    await expect(
      publisher.replace("_report.example.invalid", "TXT", ["expected"], ["proposed"], {
        signal,
      }),
    ).resolves.toBe("applied");
    expect(fetcher.mock.calls.every(([, init]) => init?.signal === signal)).toBe(true);
  });

  it("reads later-page values and deletes every existing record during replacement", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(listPage(1, 2, [{ id: "first-id", content: '"first"' }]))
      .mockResolvedValueOnce(listPage(2, 2, [{ id: "second-id", content: '"second"' }]))
      .mockResolvedValueOnce(listPage(1, 2, [{ id: "first-id", content: '"first"' }]))
      .mockResolvedValueOnce(listPage(2, 2, [{ id: "second-id", content: '"second"' }]))
      .mockResolvedValueOnce(Response.json({ success: true, result: {} }));
    const publisher = createExactValueDnsPublisher({
      apiToken: "test-token",
      zoneId: "test-zone",
      fetch: fetcher,
    });

    await expect(publisher.read("_report.example.invalid", "TXT")).resolves.toEqual([
      "first",
      "second",
    ]);
    await expect(
      publisher.replace("_report.example.invalid", "TXT", ["first", "second"], ["new"]),
    ).resolves.toBe("applied");
    expect(String(fetcher.mock.calls[1]?.[0])).toContain("page=2");
    expect(String(fetcher.mock.calls[3]?.[0])).toContain("page=2");
    expect(JSON.parse(String(fetcher.mock.calls[4]?.[1]?.body)).deletes).toEqual([
      { id: "first-id" },
      { id: "second-id" },
    ]);
  });

  it("does not treat missing pagination metadata as a complete read", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        Response.json({ success: true, result: [{ id: "first-id", content: '"first"' }] }),
      );
    const publisher = createExactValueDnsPublisher({
      apiToken: "test-token",
      zoneId: "test-zone",
      fetch: fetcher,
    });

    await expect(publisher.read("_report.example.invalid", "TXT")).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("accepts a zero-page empty result", async () => {
    const fetcher = vi.fn().mockResolvedValue(listPage(1, 0, []));
    const publisher = createExactValueDnsPublisher({
      apiToken: "test-token",
      zoneId: "test-zone",
      fetch: fetcher,
    });

    await expect(publisher.read("_report.example.invalid", "TXT")).resolves.toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(["bound", "page-error"])(
    "refuses an incomplete %s scan before writing",
    async (reason) => {
      const fetcher = vi.fn((_url: string) => {
        const page = fetcher.mock.calls.length;
        if (reason === "page-error" && page === 2) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
        return Promise.resolve(listPage(page, reason === "bound" ? 21 : 2, []));
      });
      const publisher = createExactValueDnsPublisher({
        apiToken: "test-token",
        zoneId: "test-zone",
        fetch: fetcher as typeof fetch,
      });

      await expect(publisher.replace("_report.example.invalid", "TXT", [], [])).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(reason === "bound" ? 20 : 2);
      expect(fetcher.mock.calls.every(([url]) => !String(url).includes("/batch"))).toBe(true);
    },
  );

  it("splits >255-byte TXT values into RFC 1035 quoted character strings and rejoins them on read", async () => {
    const longSpf = `v=spf1 ${Array.from({ length: 20 }, (_, i) => `ip4:198.51.100.${String(i)}/32`).join(" ")} -all`;
    expect(longSpf.length).toBeGreaterThan(255);
    const chunk1 = longSpf.slice(0, 255);
    const chunk2 = longSpf.slice(255);
    const providerWire = `"${chunk1}" "${chunk2}"`;

    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(listPage(1, 1, []))
      .mockResolvedValueOnce(Response.json({ success: true, result: {} }))
      .mockResolvedValueOnce(listPage(1, 1, [{ id: "rec-1", content: providerWire }]));

    const publisher = createExactValueDnsPublisher({
      apiToken: "test-token",
      zoneId: "test-zone",
      fetch: fetcher as typeof fetch,
    });

    await expect(
      publisher.replace("h-abc._spf.example.invalid", "TXT", [], [longSpf]),
    ).resolves.toBe("applied");
    const postedBody = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
    expect(postedBody.posts[0].content).toBe(providerWire);

    await expect(publisher.read("h-abc._spf.example.invalid", "TXT")).resolves.toEqual([longSpf]);
  });
});
