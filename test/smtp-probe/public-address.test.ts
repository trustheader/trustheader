import { describe, expect, it } from "vitest";

import { isPublicSmtpAddress } from "../../src/smtp-probe/public-address";

describe("public SMTP address classification", () => {
  it.each([
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "172.16.0.1",
    "172.31.255.254",
    "169.254.1.1",
    "192.168.1.1",
    "224.0.0.1",
    "255.255.255.255",
    "0.0.0.0",
    "::",
    "::1",
    "fc00::1",
    "fe80::1",
    "ff02::1",
    "::ffff:10.0.0.1",
    "::ffff:127.0.0.1",
    "::ffff:192.168.1.1",
    "192.0.2.1",
    "198.51.100.1",
    "203.0.113.1",
    "2001:db8::1",
    "2001::1",
    "2002::1",
  ])("rejects non-public address %s", (address) => {
    expect(isPublicSmtpAddress(address)).toBe(false);
  });

  it.each(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888"])(
    "accepts public address %s",
    (address) => expect(isPublicSmtpAddress(address)).toBe(true),
  );
});
