import { describe, expect, it, vi } from "vitest";

import { resolveInboundRdapRegistration } from "../../src/workers/processor";

describe("processor inbound enrichment wiring", () => {
  it("projects only the bounded RDAP registration date", async () => {
    const lookup = vi.fn(async () => ({
      registeredAt: "2026-08-01T00:00:00.000Z",
      expiryAt: "2027-08-01T00:00:00.000Z",
      lockCodes: ["client transfer prohibited"],
      nameservers: ["ns1.example.invalid"],
      registrantHandle: "do-not-persist",
      delegationSigned: true,
      rdapUrl: "https://rdap.example.invalid/domain/sender.invalid",
    }));

    await expect(resolveInboundRdapRegistration({ lookup }, "sender.invalid")).resolves.toEqual({
      source: "rdap",
      registeredAt: "2026-08-01T00:00:00.000Z",
    });
  });

  it("fails open when RDAP registration enrichment is unavailable", async () => {
    const lookup = vi.fn(async () => {
      throw new Error("registry unavailable");
    });

    await expect(resolveInboundRdapRegistration({ lookup }, "sender.invalid")).resolves.toBeNull();
  });
});
