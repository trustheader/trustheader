import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertInboundCaptureRequest,
  buildInboundCaptureRequestDecision,
  createD1InboundCaptureStore,
  MAX_CAPTURE_APPROVED_HEADERS,
  MAX_CAPTURE_HEADER_NAMES,
  MAX_CAPTURE_WINDOW_MS,
} from "../../../src/ingest/inbound/capture";

const now = new Date("2026-08-24T12:00:00.000Z");

afterEach(() => vi.restoreAllMocks());

const structure = {
  outerHeaderNames: ["other-header", "authentication-results", "arc-seal"],
  embeddedHeaderNames: null,
  wrapper: "direct" as const,
};

describe("inbound structure capture", () => {
  it("keeps the one-hour maximum for stored-window capture requests", () => {
    expect(MAX_CAPTURE_WINDOW_MS).toBe(60 * 60 * 1000);
  });

  it("derives approved-header order from the route-selected boundary only", () => {
    expect(
      buildInboundCaptureRequestDecision(
        { expiresAt: "2026-08-24T12:30:00.000Z" },
        structure,
        "dual-delivery",
      ),
    ).toEqual({
      outcome: "capture-present",
      request: {
        expiresAt: "2026-08-24T12:30:00.000Z",
        structure: {
          ...structure,
          selectedHeaderBoundary: "outer",
          approvedHeaderOrder: ["authentication-results", "arc-seal"],
        },
      },
    });
  });

  it("uses the embedded header boundary for a journal wrapper", () => {
    const journalStructure = {
      outerHeaderNames: ["other-header", "authentication-results", "arc-seal"],
      embeddedHeaderNames: ["other-header", "authentication-results", "arc-authentication-results"],
      wrapper: "multipart-message-rfc822" as const,
    };

    expect(
      buildInboundCaptureRequestDecision(
        { expiresAt: "2026-08-24T12:30:00.000Z" },
        journalStructure,
        "journal-wrapper",
      ),
    ).toEqual({
      outcome: "capture-present",
      request: {
        expiresAt: "2026-08-24T12:30:00.000Z",
        structure: {
          ...journalStructure,
          selectedHeaderBoundary: "embedded",
          approvedHeaderOrder: ["authentication-results", "arc-authentication-results"],
        },
      },
    });
  });

  it("continues to accept uncollapsed non-approved sequences within the stored name ceiling", () => {
    const uncollapsed = {
      ...structure,
      outerHeaderNames: ["other-header", "other-header", "authentication-results"],
    };

    expect(
      buildInboundCaptureRequestDecision(
        { expiresAt: "2026-08-24T12:30:00.000Z" },
        uncollapsed,
        "dual-delivery",
      ),
    ).toMatchObject({
      outcome: "capture-present",
      request: { structure: { outerHeaderNames: uncollapsed.outerHeaderNames } },
    });
  });

  it("does not persist a partial approved-header order when its ceiling is exceeded", () => {
    const saturatedStructure = {
      outerHeaderNames: Array.from(
        { length: MAX_CAPTURE_APPROVED_HEADERS + 1 },
        () => "authentication-results",
      ),
      embeddedHeaderNames: null,
      wrapper: "direct" as const,
    };

    expect(
      buildInboundCaptureRequestDecision(
        { expiresAt: "2026-08-24T12:30:00.000Z" },
        saturatedStructure,
        "dual-delivery",
      ),
    ).toStrictEqual({ outcome: "approved-header-cardinality-exceeded", request: undefined });
  });

  it("reports the structure-byte omission independently while both name limits remain valid", () => {
    const oversizedStructure = {
      outerHeaderNames: Array.from(
        { length: MAX_CAPTURE_HEADER_NAMES },
        () => "arc-authentication-results",
      ),
      embeddedHeaderNames: Array.from({ length: MAX_CAPTURE_APPROVED_HEADERS }, (_, index) =>
        index % 2 === 0 ? "arc-authentication-results" : "authentication-results",
      ),
      wrapper: "multipart-message-rfc822" as const,
    };

    expect(oversizedStructure.outerHeaderNames).toHaveLength(MAX_CAPTURE_HEADER_NAMES);
    expect(oversizedStructure.embeddedHeaderNames).toHaveLength(MAX_CAPTURE_APPROVED_HEADERS);
    expect(
      buildInboundCaptureRequestDecision(
        { expiresAt: "2026-08-24T12:30:00.000Z" },
        oversizedStructure,
        "journal-wrapper",
      ),
    ).toEqual({ outcome: "capture-structure-bytes-exceeded", request: undefined });
  });

  it("rejects invalid capture shape, boundary, approved names, and cardinality", () => {
    const { outcome, request: valid } = buildInboundCaptureRequestDecision(
      { expiresAt: "2026-08-24T12:30:00.000Z" },
      structure,
      "dual-delivery",
    );
    expect(outcome).toBe("capture-present");
    expect(valid).toBeDefined();
    expect(() =>
      assertInboundCaptureRequest({
        ...valid,
        structure: { ...valid?.structure, selectedHeaderBoundary: "embedded" },
      }),
    ).toThrow("inbound-capture-boundary-invalid");
    expect(() =>
      assertInboundCaptureRequest({
        ...valid,
        structure: { ...valid?.structure, approvedHeaderOrder: ["unapproved"] },
      }),
    ).toThrow("inbound-capture-invalid");
    expect(() =>
      assertInboundCaptureRequest({
        ...valid,
        structure: { ...valid?.structure, outerHeaderNames: Array.from({ length: 97 }, () => "x") },
      }),
    ).toThrow("inbound-capture-invalid");
    expect(() =>
      assertInboundCaptureRequest({
        ...valid,
        unapprovedValue: "must-not-persist",
      }),
    ).toThrow("inbound-capture-invalid");
    expect(() =>
      assertInboundCaptureRequest({
        ...valid,
        structure: { ...valid?.structure, unapprovedValue: "must-not-persist" },
      }),
    ).toThrow("inbound-capture-invalid");
    expect(() =>
      assertInboundCaptureRequest({
        ...valid,
        structure: {
          ...valid?.structure,
          embeddedHeaderNames: ["other-header"],
        },
      }),
    ).toThrow("inbound-capture-boundary-invalid");
  });

  it("uses the stored-window predicate and keeps an idempotent duplicate outcome neutral", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const bindings: unknown[][] = [];
    let calls = 0;
    const prepare = vi.fn((_sql: string) => ({
      bind: vi.fn((...parameters: unknown[]) => {
        bindings.push(parameters);
        return {
          run: vi.fn(async () => {
            calls += 1;
            return { meta: { changes: calls === 1 ? 1 : 0 } };
          }),
        };
      }),
    }));
    const store = createD1InboundCaptureStore({ prepare } as never);

    vi.useFakeTimers();
    vi.setSystemTime("2026-08-24T12:31:00.000Z");
    try {
      await store.save("tenant-a", now.toISOString(), {
        expiresAt: "2026-08-24T13:00:00.000Z",
        structure: {
          ...structure,
          selectedHeaderBoundary: "outer",
          approvedHeaderOrder: ["authentication-results", "arc-seal"],
        },
      });
      await store.save("tenant-a", "2026-08-24T12:00:00.000Z", {
        expiresAt: "2026-08-24T13:00:00.000Z",
        structure: {
          ...structure,
          selectedHeaderBoundary: "outer",
          approvedHeaderOrder: ["authentication-results", "arc-seal"],
        },
      });
    } finally {
      vi.useRealTimers();
    }

    expect(prepare).toHaveBeenCalledTimes(2);
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO inbound_capture"));
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("inbound_capture_window"));
    expect(bindings[0]).toEqual(
      expect.arrayContaining(["tenant-a", "2026-08-24T12:00:00.000Z", "2026-08-24T13:00:00.000Z"]),
    );
    expect(bindings[1]).toEqual(bindings[0]);
    expect(logs.mock.calls).toEqual([
      [JSON.stringify({ event: "inbound-capture-storage-outcome", outcome: "insert-completed" })],
      [
        JSON.stringify({
          event: "inbound-capture-storage-outcome",
          outcome: "not-inserted",
        }),
      ],
    ]);
  });

  it("rejects a future capture timestamp before persistence", async () => {
    const prepare = vi.fn();
    const store = createD1InboundCaptureStore({ prepare } as never);
    vi.useFakeTimers();
    vi.setSystemTime("2026-08-24T12:00:00.000Z");
    await expect(
      store.save("tenant-a", "2026-08-24T12:01:00.000Z", {
        expiresAt: "2026-08-24T12:30:00.000Z",
        structure: {
          ...structure,
          selectedHeaderBoundary: "outer",
          approvedHeaderOrder: ["authentication-results", "arc-seal"],
        },
      }),
    ).rejects.toThrow("inbound-capture-timestamp-future");
    vi.useRealTimers();
    expect(prepare).not.toHaveBeenCalled();
  });

  it("tolerates small forward cross-isolate clock skew up to 5 seconds and rejects skew beyond it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const prepare = vi.fn((_sql: string) => ({
      bind: vi.fn(() => ({
        run: vi.fn(async () => ({ meta: { changes: 1 } })),
      })),
    }));
    const store = createD1InboundCaptureStore({ prepare } as never);
    vi.useFakeTimers();
    vi.setSystemTime("2026-08-24T12:00:00.000Z");
    try {
      await expect(
        store.save("tenant-a", "2026-08-24T12:00:04.000Z", {
          expiresAt: "2026-08-24T12:30:00.000Z",
          structure: {
            ...structure,
            selectedHeaderBoundary: "outer",
            approvedHeaderOrder: ["authentication-results", "arc-seal"],
          },
        }),
      ).resolves.toBeUndefined();
      expect(prepare).toHaveBeenCalledTimes(1);

      await expect(
        store.save("tenant-a", "2026-08-24T12:00:06.000Z", {
          expiresAt: "2026-08-24T12:30:00.000Z",
          structure: {
            ...structure,
            selectedHeaderBoundary: "outer",
            approvedHeaderOrder: ["authentication-results", "arc-seal"],
          },
        }),
      ).rejects.toThrow("inbound-capture-timestamp-future");
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers root a tenant-scoped, bounded immediate teardown cleanup", async () => {
    const run = vi.fn(async () => ({ meta: { changes: 2 } }));
    const bind = vi.fn(() => ({ run }));
    const prepare = vi.fn((_sql: string) => ({ bind }));
    const store = createD1InboundCaptureStore({ prepare } as never);

    await expect(store.deleteForTeardown("tenant-a")).resolves.toBe(2);
    expect(prepare.mock.calls[0]?.[0]).toContain("WHERE tenant_id = ?");
    expect(prepare.mock.calls[0]?.[0]).toContain("LIMIT ?");
    expect(bind).toHaveBeenCalledWith("tenant-a", 2048);
    await expect(store.deleteForTeardown("tenant-a", 2049)).rejects.toThrow(
      "inbound-capture-cleanup-limit-invalid",
    );
    await expect(store.deleteForTeardown(" ")).rejects.toThrow("inbound-capture-tenant-invalid");
  });

  it("rejects a structure whose serialized form exceeds its storage ceiling", async () => {
    const store = createD1InboundCaptureStore({ prepare: vi.fn() } as never);
    await expect(
      store.save("tenant-a", "2099-08-24T12:00:00.000Z", {
        expiresAt: "2099-08-24T12:30:00.000Z",
        structure: {
          outerHeaderNames: Array.from({ length: 96 }, () => "arc-authentication-results"),
          embeddedHeaderNames: Array.from({ length: 96 }, () => "arc-authentication-results"),
          wrapper: "multipart-message-rfc822",
          selectedHeaderBoundary: "embedded",
          approvedHeaderOrder: Array.from(
            { length: 32 },
            () => "arc-authentication-results" as const,
          ),
        },
      }),
    ).rejects.toThrow("inbound-capture-byte-limit-exceeded");
  });

  it("does not enqueue an oversized optional capture structure", () => {
    expect(
      buildInboundCaptureRequestDecision(
        { expiresAt: "2026-08-24T12:30:00.000Z" },
        {
          outerHeaderNames: Array.from(
            { length: 96 },
            (_, index) => `x-${String(index).padStart(59, "a")}`,
          ),
          embeddedHeaderNames: null,
          wrapper: "direct",
        },
        "dual-delivery",
      ),
    ).toStrictEqual({ outcome: "capture-structure-bytes-exceeded", request: undefined });
  });
});
