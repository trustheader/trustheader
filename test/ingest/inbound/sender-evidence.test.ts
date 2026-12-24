import { describe, expect, it } from "vitest";

import { extractInboundHeaders } from "../../../src/ingest/inbound/headers";
import {
  classifyDisplayNameMismatch,
  inboundSenderHmac,
  parseHeaderFromIdentity,
} from "../../../src/ingest/inbound/sender-evidence";

function messageStream(raw: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(raw));
      controller.close();
    },
  });
}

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
    expect(parseHeaderFromIdentity(undefined)).toBeNull();
    expect(parseHeaderFromIdentity("Name <>")).toBeNull();
    expect(parseHeaderFromIdentity("Name <   >")).toBeNull();
    expect(parseHeaderFromIdentity("Name <person@origin.invalid>>")).toBeNull();
    expect(parseHeaderFromIdentity("person@origin.invalid>")).toBeNull();
    expect(parseHeaderFromIdentity("<person@origin.invalid")).toBeNull();
    expect(parseHeaderFromIdentity(`<${"a".repeat(320)}@origin.invalid>`)).toBeNull();
    expect(parseHeaderFromIdentity("< person@origin.invalid >")).toEqual({
      address: "person@origin.invalid",
      displayName: null,
    });
    expect(classifyDisplayNameMismatch(null)).toBe("unassessable");
    await expect(inboundSenderHmac("not-an-address", "key")).rejects.toThrow(
      "inbound-sender-address-invalid",
    );
    await expect(inboundSenderHmac("person@origin.invalid", "")).rejects.toThrow(
      "inbound-sender-hmac-key-unavailable",
    );
  });

  it("parses unclosed angle-bracket From and Reply-To headers with long whitespace in linear time", async () => {
    const unclosed = `<${" ".repeat(4_000)}x`;

    const directStart = performance.now();
    expect(parseHeaderFromIdentity(unclosed)).toBeNull();
    expect(performance.now() - directStart).toBeLessThan(50);

    const fromStart = performance.now();
    const withUnclosedFrom = await extractInboundHeaders(
      messageStream(
        `From: ${unclosed}\r\nReply-To: reply@origin.invalid\r\nTo: receiver@tenant.invalid\r\n\r\nbody\r\n`,
      ),
    );
    expect(performance.now() - fromStart).toBeLessThan(50);
    expect(withUnclosedFrom.outer.senderDomain).toBeNull();
    expect(withUnclosedFrom.outer.replyToDomain).toBe("origin.invalid");

    const replyStart = performance.now();
    const withUnclosedReplyTo = await extractInboundHeaders(
      messageStream(
        `From: sender@origin.invalid\r\nReply-To: ${unclosed}\r\nTo: receiver@tenant.invalid\r\n\r\nbody\r\n`,
      ),
    );
    expect(performance.now() - replyStart).toBeLessThan(50);
    expect(withUnclosedReplyTo.outer.senderDomain).toBe("origin.invalid");
    expect(withUnclosedReplyTo.outer.replyToDomain).toBeUndefined();
  });

  it("classifies long display names in linear time while preserving address extraction", () => {
    expect(
      classifyDisplayNameMismatch({
        address: "person@origin.invalid",
        displayName: "contact (other@outside.invalid)",
      }),
    ).toBe("mismatch");
    expect(
      classifyDisplayNameMismatch({
        address: "person@origin.invalid",
        displayName: "contact (person@origin.invalid)",
      }),
    ).toBe("match");
    expect(
      classifyDisplayNameMismatch({
        address: "person@origin.invalid",
        displayName: "@origin.invalid",
      }),
    ).toBe("unassessable");
    expect(
      classifyDisplayNameMismatch({
        address: "person@origin.invalid",
        displayName: "person@",
      }),
    ).toBe("unassessable");

    const longWithoutAt = "a".repeat(12_000);
    const start = performance.now();
    expect(
      classifyDisplayNameMismatch({
        address: "person@origin.invalid",
        displayName: longWithoutAt,
      }),
    ).toBe("unassessable");
    expect(
      classifyDisplayNameMismatch({
        address: "person@origin.invalid",
        displayName: `${longWithoutAt}@`,
      }),
    ).toBe("unassessable");
    expect(performance.now() - start).toBeLessThan(50);
  });
});
