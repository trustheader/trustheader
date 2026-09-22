import { describe, expect, it } from "vitest";

import type { ProbeAddress, ProbeAddressStore, ProbeResult } from "../../../src/features/probe";
import { issueProbeAddress } from "../../../src/features/probe";
import { handleProbeAtIngest, readProbeAuthenticationHeaders } from "../../../src/ingest/probe";

const reportingDomain = "reports.example.invalid";
const domain = "sender.example.invalid";

describe("probe ingest", () => {
  it("stores only bounded authentication verdicts and cancels before archive work", async () => {
    const store = new MemoryProbeStore();
    const issued = await issueProbeAddress({
      store,
      tenantId: "tenant-a",
      domain,
      reportingDomain,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      fillRandom: (bytes) => bytes.fill(3),
    });
    const message = messageFor(
      issued.address,
      "Authentication-Results: receiver.example.invalid; spf=pass smtp.mailfrom=sender.example.invalid; dkim=pass header.d=sender.example.invalid\r\n\r\nbody that must not be archived",
    );

    await expect(
      handleProbeAtIngest({
        message,
        reportingDomain,
        enabled: true,
        store,
        now: () => new Date("2026-01-01T00:00:01.000Z"),
      }),
    ).resolves.toBe(true);
    expect(store.results).toHaveLength(1);
    expect(store.results[0]?.verdicts).toEqual([
      { method: "spf", result: "pass" },
      { method: "dkim", result: "pass" },
    ]);
    expect(store.results[0]?.explanations.join(" ")).not.toContain(
      "body that must not be archived",
    );
  });

  it("fails closed while probes are disabled", async () => {
    const store = new MemoryProbeStore();
    const issued = await issueProbeAddress({
      store,
      tenantId: "tenant-a",
      domain,
      reportingDomain,
      fillRandom: (bytes) => bytes.fill(4),
    });
    let rejection: string | undefined;
    const message = messageFor(
      issued.address,
      "Authentication-Results: receiver.example.invalid; spf=pass\r\n\r\n",
    );
    message.setReject = (reason) => {
      rejection = reason;
    };

    await expect(
      handleProbeAtIngest({ message, reportingDomain, enabled: false, store }),
    ).resolves.toBe(true);
    expect(rejection).toBe("authentication probe is disabled");
    expect(store.results).toEqual([]);
  });

  it("rejects hostile oversized authentication headers without preserving source", async () => {
    const value = `Authentication-Results: ${"x".repeat(9_000)}\r\n\r\n`;
    await expect(readProbeAuthenticationHeaders(stream(value))).rejects.toThrow(
      "probe-header-limit-exceeded",
    );
  });

  it("contains hostile oversized headers at the probe edge instead of retrying them", async () => {
    const store = new MemoryProbeStore();
    const issued = await issueProbeAddress({
      store,
      tenantId: "tenant-a",
      domain,
      reportingDomain,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      fillRandom: (bytes) => bytes.fill(5),
    });
    const message = messageFor(
      issued.address,
      `Authentication-Results: ${"x".repeat(9_000)}\r\n\r\nbody that must not be archived`,
    );

    await expect(
      handleProbeAtIngest({
        message,
        reportingDomain,
        enabled: true,
        store,
        now: () => new Date("2026-01-01T00:00:01.000Z"),
      }),
    ).resolves.toBe(true);
    expect(store.results).toHaveLength(1);
    expect(store.results[0]?.verdicts).toEqual([{ method: "authentication", result: "malformed" }]);
    expect(store.results[0]?.explanations.join(" ")).not.toContain(
      "body that must not be archived",
    );
  });
});

function messageFor(to: string, source: string) {
  return {
    to,
    headers: new Headers(),
    raw: stream(source),
    setReject: (_reason: string) => undefined,
  };
}
function stream(value: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(value));
      controller.close();
    },
  });
}

class MemoryProbeStore implements ProbeAddressStore {
  readonly addresses = new Map<string, ProbeAddress>();
  readonly results: ProbeResult[] = [];
  async issue(address: ProbeAddress): Promise<void> {
    this.addresses.set(address.tokenHash, address);
  }
  async findByTokenHash(tokenHash: string): Promise<ProbeAddress | null> {
    return this.addresses.get(tokenHash) ?? null;
  }
  async find(tenantId: string, requestedDomain: string): Promise<ProbeAddress | null> {
    return (
      [...this.addresses.values()].find(
        (address) => address.tenantId === tenantId && address.domain === requestedDomain,
      ) ?? null
    );
  }
  async revoke(): Promise<boolean> {
    return false;
  }
  async saveResult(result: ProbeResult): Promise<void> {
    this.results.push(result);
  }
  async listResults(): Promise<readonly ProbeResult[]> {
    return this.results;
  }
}
