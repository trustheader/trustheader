import { describe, expect, it, vi } from "vitest";

import { createExactValueDnsPublisher } from "../../src/dns/exact-value-publisher";

describe("exact-value DNS publisher", () => {
  it("rejects stale provider state before an update request", async () => {
    const fetcher = vi.fn(() =>
      Promise.resolve(
        Response.json({ success: true, result: [{ id: "record-id", content: '"other"' }] }),
      ),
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
      .mockResolvedValueOnce(
        Response.json({ success: true, result: [{ id: "record-id", content: '"expected"' }] }),
      )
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
      .mockResolvedValueOnce(
        Response.json({ success: true, result: [{ id: "record-id", content: '"expected"' }] }),
      )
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
});
