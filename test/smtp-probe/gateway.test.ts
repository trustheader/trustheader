import { describe, expect, it, vi } from "vitest";

import { SMTP_PROBE_CONTRACT_VERSION, type SmtpProbeRequestV1 } from "../../src/assessment/prober";
import type { Resolver } from "../../src/shared/resolver";
import {
  createDurableProbeAdmission,
  createInMemoryProbeAdmission,
  handleSmtpProbeRequest,
  pruneExpiredProbeSecurityState,
  type SmtpProbeGatewayDependencies,
} from "../../src/smtp-probe/gateway";

describe("SMTP probe gateway", () => {
  it("authenticates before JSON, ownership, DNS or container work", async () => {
    const ownership = vi.fn();
    const query = vi.fn();
    const probe = vi.fn();
    const response = await handleSmtpProbeRequest(
      request("not json"),
      dependencies({
        authenticate: () => Promise.reject(new Error("synthetic invalid signature")),
        isActiveDomain: ownership,
        resolver: { query } as unknown as Resolver,
        container: { probe },
      }),
    );
    expect(response.status).toBe(401);
    expect(ownership).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("rejects missing, inactive or foreign ownership before DNS and container work", async () => {
    const query = vi.fn();
    const probe = vi.fn();
    const response = await handleSmtpProbeRequest(
      request(JSON.stringify(probeRequest())),
      dependencies({
        isActiveDomain: vi.fn(() => Promise.resolve(false)),
        resolver: { query } as unknown as Resolver,
        container: { probe },
      }),
    );
    expect(response.status).toBe(403);
    expect(query).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it.each(["absent-mx", "changed-tlsa", "unsigned-tlsa", "private-address"] as const)(
    "rejects independently invalid target state: %s",
    async (scenario) => {
      const probe = vi.fn();
      const response = await handleSmtpProbeRequest(
        request(JSON.stringify(probeRequest())),
        dependencies({ resolver: targetResolver(scenario), container: { probe } }),
      );
      expect(response.status).toBe(403);
      expect(probe).not.toHaveBeenCalled();
    },
  );

  it("reports transient address-resolution failures as unavailable", async () => {
    const response = await handleSmtpProbeRequest(
      request(JSON.stringify(probeRequest())),
      dependencies({ resolver: targetResolver("address-servfail") }),
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "target-validation-unavailable" },
    });
  });

  it("passes only a pinned public address to the bounded container invocation", async () => {
    const probe = vi.fn(
      (input: Parameters<SmtpProbeGatewayDependencies["container"]["probe"]>[0]) =>
        Promise.resolve(probeResult(input.request)),
    );
    const response = await handleSmtpProbeRequest(
      request(JSON.stringify(probeRequest())),
      dependencies({ resolver: targetResolver("valid"), container: { probe } }),
    );
    expect(response.status).toBe(200);
    expect(probe).toHaveBeenCalledWith(
      expect.objectContaining({ pinnedAddress: "8.8.8.8", maximumSeconds: 30 }),
      expect.any(AbortSignal),
    );
  });

  it("allows the container to return its own 30-second deadline result", async () => {
    vi.useFakeTimers();
    try {
      const probe = vi.fn(
        (input: Parameters<SmtpProbeGatewayDependencies["container"]["probe"]>[0]) =>
          new Promise((resolve) => {
            setTimeout(() => resolve(probeResult(input.request)), 30_001);
          }),
      );
      const response = handleSmtpProbeRequest(
        request(JSON.stringify(probeRequest())),
        dependencies({ resolver: targetResolver("valid"), container: { probe } }),
      );

      await vi.advanceTimersByTimeAsync(30_001);

      await expect(response).resolves.toMatchObject({ status: 200 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts timed-out container work before releasing admission", async () => {
    vi.useFakeTimers();
    try {
      const release = vi.fn();
      let observedSignal: AbortSignal | undefined;
      const probe = vi.fn(
        (
          _input: Parameters<SmtpProbeGatewayDependencies["container"]["probe"]>[0],
          signal?: AbortSignal,
        ) => {
          observedSignal = signal;
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        },
      );
      const response = handleSmtpProbeRequest(
        request(JSON.stringify(probeRequest())),
        dependencies({
          resolver: targetResolver("valid"),
          admission: { acquire: () => Promise.resolve(release) },
          container: { probe },
        }),
      );

      await vi.advanceTimersByTimeAsync(35_001);

      await expect(response).resolves.toMatchObject({ status: 502 });
      expect(observedSignal?.aborted).toBe(true);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects the fifth concurrent request and both rate overflows", async () => {
    let now = 1_788_393_600_000;
    const admission = createInMemoryProbeAdmission(() => now);
    const releases = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        admission.acquire("key-one", `mx${String(index)}.invalid`),
      ),
    );
    await expect(admission.acquire("key-one", "mx5.invalid")).resolves.toBeNull();
    for (const release of releases) release?.();

    for (let index = 0; index < 6; index += 1) {
      const release = await admission.acquire("target-key", "mx.invalid");
      expect(release).not.toBeNull();
      release?.();
    }
    await expect(admission.acquire("target-key", "mx.invalid")).resolves.toBeNull();

    now += 60_001;
    for (let index = 0; index < 60; index += 1) {
      const release = await admission.acquire("principal-key", `mx${String(index)}.invalid`);
      expect(release).not.toBeNull();
      release?.();
    }
    await expect(admission.acquire("principal-key", "overflow.invalid")).resolves.toBeNull();
  });

  it("releases a durable concurrency slot when rate storage fails", async () => {
    let fail = true;
    const storage = {
      transaction: async (callback: (transaction: unknown) => Promise<boolean>) => {
        if (fail) {
          fail = false;
          throw new Error("synthetic storage failure");
        }
        return callback({
          get: () => Promise.resolve(undefined),
          put: () => Promise.resolve(),
        });
      },
    } as unknown as DurableObjectStorage;
    const admission = createDurableProbeAdmission(storage);

    await expect(admission.acquire("key-one", "failed.invalid")).rejects.toThrow("storage failure");
    const releases = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        admission.acquire("key-one", `mx${String(index)}.invalid`),
      ),
    );
    expect(releases.every((release) => release !== null)).toBe(true);
    await expect(admission.acquire("key-one", "overflow.invalid")).resolves.toBeNull();
    for (const release of releases) release?.();
  });

  it("paginates bounded pruning across nonce and rate security state", async () => {
    const now = 1_788_393_600_000;
    const values = new Map<string, unknown>();
    for (let index = 0; index < 130; index += 1) {
      values.set(`nonce:${String(index).padStart(3, "0")}`, now - 1);
      values.set(`rate:${String(index).padStart(3, "0")}`, { expiresAt: now - 1 });
    }
    values.set("nonce:current", now + 60_000);
    values.set("rate:current", { expiresAt: now + 60_000 });
    const storage = {
      list: vi.fn((options: DurableObjectListOptions) => {
        const selected = [...values]
          .filter(
            ([key]) =>
              key.startsWith(options.prefix ?? "") &&
              (options.startAfter === undefined || key > options.startAfter),
          )
          .sort(([left], [right]) => left.localeCompare(right))
          .slice(0, options.limit);
        return Promise.resolve(new Map(selected));
      }),
      delete: vi.fn((keys: string[]) => {
        for (const key of keys) values.delete(key);
        return Promise.resolve(keys.length);
      }),
    } as unknown as DurableObjectStorage;

    await pruneExpiredProbeSecurityState(storage, () => now);

    expect([...values.keys()].sort()).toEqual(["nonce:current", "rate:current"]);
    expect(storage.list).toHaveBeenCalledTimes(4);
    expect(
      (storage.list as unknown as ReturnType<typeof vi.fn>).mock.calls.every(
        ([options]) => options.limit === 128,
      ),
    ).toBe(true);
    expect(storage.delete).toHaveBeenCalledTimes(4);
  });
});

function dependencies(
  overrides: Partial<SmtpProbeGatewayDependencies> = {},
): SmtpProbeGatewayDependencies {
  return {
    authenticate: () => Promise.resolve({ keyId: "key-one", tenantId: "tenant-one" }),
    isActiveDomain: () => Promise.resolve(true),
    resolver: targetResolver("valid"),
    admission: createInMemoryProbeAdmission(),
    container: { probe: (input) => Promise.resolve(probeResult(input.request)) },
    ...overrides,
  };
}

function request(body: string): Request {
  return new Request("https://smtp-probe.internal/v1/smtp/probes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

function targetResolver(
  scenario:
    | "valid"
    | "absent-mx"
    | "changed-tlsa"
    | "unsigned-tlsa"
    | "private-address"
    | "address-servfail",
): Resolver {
  return {
    query(name, type): Promise<never> {
      if (type === "MX")
        return Promise.resolve(
          jsonMessage(
            scenario === "absent-mx"
              ? []
              : [{ name, type: 15, TTL: 60, data: "10 mx.example.invalid." }],
            true,
          ),
        ) as never;
      if (type === "TLSA")
        return Promise.resolve(
          jsonMessage(
            [
              {
                name,
                type: 52,
                TTL: 60,
                data: `3 1 1 ${scenario === "changed-tlsa" ? "cd".repeat(32) : "ab".repeat(32)}`,
              },
            ],
            scenario !== "unsigned-tlsa",
          ),
        ) as never;
      if (type === "A")
        return Promise.resolve(
          jsonMessage(
            [
              {
                name,
                type: 1,
                TTL: 60,
                data: scenario === "private-address" ? "127.0.0.1" : "8.8.8.8",
              },
            ],
            true,
            scenario === "address-servfail" ? 2 : 0,
          ),
        ) as never;
      return Promise.resolve(jsonMessage([], true)) as never;
    },
  };
}

function jsonMessage(Answer: readonly unknown[], AD: boolean, Status = 0) {
  return { transport: "json", resolver: "primary", message: { Status, AD, Answer } };
}

function probeRequest(): SmtpProbeRequestV1 {
  return {
    version: SMTP_PROBE_CONTRACT_VERSION,
    requestId: "00000000-0000-4000-8000-000000000001",
    target: { policyDomain: "example.invalid", mxHost: "mx.example.invalid", port: 25 },
    clientHelloName: "probe.example.invalid",
    tlsaRecords: [{ usage: 3, selector: 1, matchingType: 1, associationData: "ab".repeat(32) }],
  };
}

function probeResult(requestValue: SmtpProbeRequestV1) {
  return {
    version: SMTP_PROBE_CONTRACT_VERSION,
    requestId: requestValue.requestId,
    target: requestValue.target,
    status: "failed",
    startedAt: "2026-09-03T00:00:00.000Z",
    completedAt: "2026-09-03T00:00:01.000Z",
    starttls: {
      advertised: false,
      negotiated: false,
      replyCode: null,
      failure: { code: "synthetic", detail: "Synthetic", retryable: true },
    },
    tls: {
      version: null,
      cipher: null,
      peerNameMatched: null,
      peerCertificates: [],
      leafExpiresAt: null,
    },
    tlsa: {
      status: "not-evaluated",
      dnssecValidated: true,
      matchedRecordIndexes: [],
      detail: "Synthetic",
    },
    error: { code: "synthetic", detail: "Synthetic", retryable: true },
  };
}
