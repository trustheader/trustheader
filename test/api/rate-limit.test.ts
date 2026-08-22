import { describe, expect, it, vi } from "vitest";
import {
  authenticatedIdentityKey,
  enforceAuthenticatedApiRateLimit,
} from "../../src/api/rate-limit";

describe("authenticatedIdentityKey", () => {
  it("keeps a service-token key stable across ephemeral JWT claims", () => {
    const firstKey = authenticatedIdentityKey({
      sub: "",
      common_name: "  stable-service-token  ",
      email: "fallback-one@example.invalid",
      iat: 1_785_000_000,
      exp: 1_785_000_060,
    });
    const secondKey = authenticatedIdentityKey({
      sub: "",
      common_name: "stable-service-token",
      email: "fallback-two@example.invalid",
      iat: 1_785_000_030,
      exp: 1_785_000_090,
    });

    expect(firstKey).toBe("access:service:stable-service-token");
    expect(secondKey).toBe(firstKey);
  });

  it("does not invent a human identity from the mutable email claim", () => {
    expect(authenticatedIdentityKey({ email: "operator@example.invalid" })).toBeNull();
  });
});

describe("enforceAuthenticatedApiRateLimit", () => {
  it("coordinates by authenticated identity and exposes recovery timing", async () => {
    const admit = vi.fn(() => Promise.resolve({ admitted: false, retryAfterSeconds: 17 }));
    const getByName = vi.fn(() => ({ admit }));

    const response = await enforceAuthenticatedApiRateLimit({ sub: "human-1" }, { getByName });

    expect(getByName).toHaveBeenCalledExactlyOnceWith("access:subject:human-1");
    expect(admit).toHaveBeenCalledOnce();
    expect(response?.status).toBe(429);
    expect(response?.headers.get("retry-after")).toBe("17");
  });

  it("fails closed when the global coordinator RPC is unavailable", async () => {
    const response = await enforceAuthenticatedApiRateLimit(
      { sub: "human-1" },
      {
        getByName: () => ({
          admit: () => Promise.reject(new Error("Durable Object unavailable")),
        }),
      },
    );

    expect(response?.status).toBe(500);
  });
});
