import { describe, expect, it, vi } from "vitest";

import { handleInboundCopyAtEdge } from "../../../src/ingest/inbound/edge";

const token = "a".repeat(48);
const receivedAt = "2026-08-24T12:00:00.000Z";

describe("inbound edge integration", () => {
  it.each([
    ["disabled", undefined, []],
    ["unknown", "true", []],
  ])("discards %s inbound-shaped mail before any content write", async (_case, enabled, rows) => {
    const input = stream("From: sender@source.invalid\r\n\r\nSECRET");
    const rejected: string[] = [];
    const send = vi.fn();
    const handled = await handleInboundCopyAtEdge({
      message: {
        to: `inbound-${token}@reports.invalid`,
        raw: input.raw,
        rawSize: 64,
        setReject: (reason) => rejected.push(reason),
      },
      env: {
        DB: directoryDatabase(rows),
        INGEST_QUEUE: { send },
        REPORTING_DOMAIN: "reports.invalid",
        ...(enabled === undefined ? {} : { INBOUND_ANALYSIS_ENABLED: enabled }),
      },
      receivedAt,
    });
    expect(handled).toBe(true);
    expect(input.cancel).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(rejected).toHaveLength(1);
  });

  it("discards a throttled copy before reading headers or queueing", async () => {
    const input = stream("From: sender@source.invalid\r\n\r\nSECRET");
    const send = vi.fn();
    await handleInboundCopyAtEdge({
      message: {
        to: `inbound-${token}@reports.invalid`,
        raw: input.raw,
        rawSize: 64,
        setReject: vi.fn(),
      },
      env: {
        DB: directoryDatabase([activeAddress()]),
        INGEST_QUEUE: { send },
        INGEST_RATE_LIMITER: { limit: async () => ({ success: false }) },
        INBOUND_ANALYSIS_ENABLED: "true",
        REPORTING_DOMAIN: "reports.invalid",
      },
      receivedAt,
    });
    expect(input.cancel).toHaveBeenCalledOnce();
    expect(input.pulls.mock.calls.length).toBeLessThanOrEqual(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("cancels and rejects when the admission backend is unavailable", async () => {
    const input = stream("From: sender@source.invalid\r\n\r\nSECRET");
    const rejected: string[] = [];
    const send = vi.fn();
    await handleInboundCopyAtEdge({
      message: {
        to: `inbound-${token}@reports.invalid`,
        raw: input.raw,
        rawSize: 64,
        setReject: (reason) => rejected.push(reason),
      },
      env: {
        DB: directoryDatabase([activeAddress()]),
        INGEST_QUEUE: { send },
        INGEST_RATE_LIMITER: {
          limit: async () => {
            throw new Error("quota backend unavailable");
          },
        },
        INBOUND_ANALYSIS_ENABLED: "true",
        REPORTING_DOMAIN: "reports.invalid",
      },
      receivedAt,
    });

    expect(input.cancel).toHaveBeenCalledOnce();
    expect(input.pulls.mock.calls.length).toBeLessThanOrEqual(1);
    expect(rejected).toEqual(["inbound admission rejected: policy-unavailable"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("cancels at the header boundary and queues metadata only", async () => {
    const input = stream([
      "From: Sender <sender@source.invalid>\r\nTo: User <user@tenant.invalid>\r\nAuthentication-Results: receiver.invalid; spf=pass\r\n\r\n",
      "SECRET BODY",
    ]);
    const queued: unknown[] = [];
    await handleInboundCopyAtEdge({
      message: {
        to: `inbound-${token}@reports.invalid`,
        raw: input.raw,
        rawSize: 180,
        setReject: vi.fn(),
      },
      env: {
        DB: directoryDatabase([activeAddress()], ["tenant.invalid"]),
        INGEST_QUEUE: {
          send(message) {
            queued.push(message);
            return Promise.resolve();
          },
        },
        INGEST_RATE_LIMITER: { limit: async () => ({ success: true }) },
        INBOUND_ANALYSIS_ENABLED: "true",
        REPORTING_DOMAIN: "reports.invalid",
      },
      receivedAt,
      receiptId: () => "receipt-synthetic",
    });
    expect(input.cancel).toHaveBeenCalledOnce();
    expect(queued).toHaveLength(1);
    const serialized = JSON.stringify(queued);
    expect(serialized).toContain("receipt-synthetic");
    for (const forbidden of ["SECRET", "BODY", "user@", "r2Key", "raw"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});

function activeAddress() {
  return {
    tenant_id: "tenant-a",
    policy_domain: "tenant.invalid",
    ingest_mode: "central",
    address_kind: "central-token",
    address_key: token,
    state: "active",
  };
}

function directoryDatabase(addresses: readonly unknown[], domains: readonly string[] = []) {
  return {
    prepare(sql: string) {
      return {
        bind() {
          return {
            all: async () => ({
              results: sql.includes("FROM ingest_address")
                ? addresses
                : domains.map((domain) => ({ domain })),
            }),
          };
        },
      };
    },
  } as unknown as D1Database;
}

function stream(value: string | readonly string[]) {
  const cancel = vi.fn();
  const pulls = vi.fn();
  const chunks = typeof value === "string" ? [value] : [...value];
  let index = 0;
  return {
    cancel,
    pulls,
    raw: new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls();
        const chunk = chunks[index++];
        if (chunk === undefined) controller.close();
        else controller.enqueue(new TextEncoder().encode(chunk));
      },
      cancel,
    }),
  };
}
