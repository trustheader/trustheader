import { describe, expect, it } from "vitest";
import { POSTMARK_SPAMCHECK_URL } from "../../src/api/modules/spam-check";

describe("SpamCheck outbound request in workerd", () => {
  it("isolates the rejected option and accepts the corrected request without network", () => {
    expect(navigator.userAgent).toBe("Cloudflare-Workers");
    const body = JSON.stringify({
      email: "From: sender@example.invalid\r\n\r\nHello",
      options: "long",
    });
    const init: RequestInit = {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body,
    };
    const rejected =
      'Invalid redirect value, must be one of "follow" or "manual" ("error" won\'t be implemented since it does not make sense at the edge; use "manual" and check the response status code).';
    expect(() => new Request(POSTMARK_SPAMCHECK_URL, init)).toThrow(rejected);
    expect(
      () => new Request(POSTMARK_SPAMCHECK_URL, { method: "POST", redirect: "error" }),
    ).toThrow(rejected);
    for (const option of ["cache", "headers", "body"] as const) {
      expect(
        () => new Request(POSTMARK_SPAMCHECK_URL, { method: "POST", [option]: init[option] }),
      ).not.toThrow();
    }
    expect(
      () => new Request(POSTMARK_SPAMCHECK_URL, { ...init, redirect: "manual" }),
    ).not.toThrow();
  });
});
