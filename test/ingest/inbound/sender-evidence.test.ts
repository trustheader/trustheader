import { describe, expect, it } from "vitest";

import {
  classifyDisplayNameMismatch,
  inboundSenderHmac,
  parseHeaderFromIdentity,
} from "../../../src/ingest/inbound/sender-evidence";

describe("inbound sender evidence", () => {
  it("normalizes each full address and keeps forwarded identities distinguishable", async () => {
    const secret = "fictional-environment-specific-subject-key";
    const envelope = await inboundSenderHmac(" Relay@Forwarder.Invalid ", secret);
    const header = await inboundSenderHmac("Person@Origin.Invalid", secret);

    expect(envelope).toMatch(/^[0-9a-f]{64}$/u);
    expect(header).toMatch(/^[0-9a-f]{64}$/u);
    expect(envelope).not.toBe(header);
    await expect(inboundSenderHmac("relay@forwarder.invalid", secret)).resolves.toBe(envelope);
    await expect(
      inboundSenderHmac("relay@forwarder.invalid", "another-environment-key"),
    ).resolves.not.toBe(envelope);
  });

  it("compares a display-name address only with header From", () => {
    expect(
      classifyDisplayNameMismatch(
        parseHeaderFromIdentity('"person@origin.invalid" <person@origin.invalid>'),
      ),
    ).toBe("match");
    expect(
      classifyDisplayNameMismatch(
        parseHeaderFromIdentity('"executive@tenant.invalid" <attacker@outside.invalid>'),
      ),
    ).toBe("mismatch");
    expect(classifyDisplayNameMismatch(parseHeaderFromIdentity("person@origin.invalid"))).toBe(
      "no-display-name",
    );
    expect(
      classifyDisplayNameMismatch(parseHeaderFromIdentity("Ordinary Person <p@origin.invalid>")),
    ).toBe("unassessable");
    expect(parseHeaderFromIdentity('"Doe, Jane" <person@origin.invalid>')).toEqual({
      address: "person@origin.invalid",
      displayName: "Doe, Jane",
    });
  });

  it("fails closed for ambiguous or invalid header identities and absent keys", async () => {
    expect(parseHeaderFromIdentity("one@a.invalid, two@b.invalid")).toBeNull();
    expect(classifyDisplayNameMismatch(null)).toBe("unassessable");
    await expect(inboundSenderHmac("not-an-address", "key")).rejects.toThrow(
      "inbound-sender-address-invalid",
    );
    await expect(inboundSenderHmac("person@origin.invalid", "")).rejects.toThrow(
      "inbound-sender-hmac-key-unavailable",
    );
  });
});
