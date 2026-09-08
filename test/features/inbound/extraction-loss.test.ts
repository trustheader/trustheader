import { describe, expect, it, vi } from "vitest";

import {
  createD1InboundExtractionLossReader,
  trailingInboundExtractionLossWindow,
} from "../../../src/features/inbound/extraction-loss";

describe("inbound extraction-loss reader", () => {
  it("returns only count-only minute buckets as a partial lower-bound observation", async () => {
    const all = vi.fn(() =>
      Promise.resolve({
        results: [
          { reason: "inbound-header-bytes-exceeded", rejection_count: 2 },
          { reason: "inbound-non-message-part-too-large", rejection_count: 3 },
        ],
      }),
    );
    const bind = vi.fn(() => ({ all }));
    const reader = createD1InboundExtractionLossReader({
      prepare: vi.fn(() => ({ bind })),
    } as never);

    await expect(
      reader.read("tenant-a", {
        start: "2026-08-01T00:00:30.000Z",
        end: "2026-08-01T00:04:20.000Z",
      }),
    ).resolves.toEqual({
      window: { start: "2026-08-01T00:00:30.000Z", end: "2026-08-01T00:04:20.000Z" },
      observationState: "partial",
      recordedRejections: 5,
      byReason: [
        { reason: "inbound-header-bytes-exceeded", count: 2 },
        { reason: "inbound-non-message-part-too-large", count: 3 },
      ],
      rejectionShare: null,
    });
    expect(bind).toHaveBeenCalledWith(
      "tenant-a",
      "2026-08-01T00:01:00.000Z",
      "2026-08-01T00:04:00.000Z",
    );
  });

  it("accepts a mixed aggregate containing the cardinality budget reason", async () => {
    const reader = createD1InboundExtractionLossReader({
      prepare: () => ({
        bind: () => ({
          all: () =>
            Promise.resolve({
              results: [
                { reason: "cardinality-budget-exceeded", rejection_count: 2 },
                { reason: "inbound-header-bytes-exceeded", rejection_count: 3 },
              ],
            }),
        }),
      }),
    } as never);

    await expect(
      reader.read("tenant-a", {
        start: "2026-08-01T00:00:00.000Z",
        end: "2026-08-01T00:01:00.000Z",
      }),
    ).resolves.toEqual({
      window: { start: "2026-08-01T00:00:00.000Z", end: "2026-08-01T00:01:00.000Z" },
      observationState: "partial",
      recordedRejections: 5,
      byReason: [
        { reason: "cardinality-budget-exceeded", count: 2 },
        { reason: "inbound-header-bytes-exceeded", count: 3 },
      ],
      rejectionShare: null,
    });
  });

  it("keeps no rows unavailable rather than calling them zero rejections", async () => {
    const reader = createD1InboundExtractionLossReader({
      prepare: () => ({ bind: () => ({ all: () => Promise.resolve({ results: [] }) }) }),
    } as never);

    await expect(
      reader.read("tenant-a", {
        start: "2026-08-01T00:00:00.000Z",
        end: "2026-08-01T00:01:00.000Z",
      }),
    ).resolves.toEqual({
      window: { start: "2026-08-01T00:00:00.000Z", end: "2026-08-01T00:01:00.000Z" },
      observationState: "unavailable",
      recordedRejections: null,
      byReason: [],
      rejectionShare: null,
    });
  });

  it("rejects malformed or unrecognised aggregate rows rather than rendering them", async () => {
    const reader = createD1InboundExtractionLossReader({
      prepare: () => ({
        bind: () => ({
          all: () =>
            Promise.resolve({
              results: [{ reason: "unknown-extraction-reason", rejection_count: 1 }],
            }),
        }),
      }),
    } as never);

    await expect(
      reader.read("tenant-a", {
        start: "2026-08-01T00:00:00.000Z",
        end: "2026-08-01T00:01:00.000Z",
      }),
    ).rejects.toThrow("Inbound extraction-loss row is invalid.");
  });

  it("uses an explicit thirty-day UTC minute-aligned display window", () => {
    expect(trailingInboundExtractionLossWindow(new Date("2026-08-31T12:34:56.789Z"))).toEqual({
      start: "2026-08-01T12:34:00.000Z",
      end: "2026-08-31T12:34:00.000Z",
    });
  });
});
