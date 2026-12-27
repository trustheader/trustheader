import { describe, expect, it, vi } from "vitest";
import { fetchAndValidateLogo } from "../../../../src/assessment/checks/bimi/media";

const logo =
  '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Mark</title></svg>';

describe("BIMI media outbound fetch", () => {
  it.each([
    [
      "302",
      () =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://other.example.invalid/logo.svg" },
          }),
        ),
      false,
      "Logo retrieval returned a non-success status.",
    ],
    [
      "TypeError",
      () => Promise.reject(new TypeError("request rejected")),
      false,
      "Logo retrieval failed.",
    ],
    [
      "timeout",
      () => Promise.reject(new DOMException("Timed out", "TimeoutError")),
      false,
      "Logo retrieval failed.",
    ],
    [
      "200",
      () => Promise.resolve(new Response(logo, { headers: { "content-type": "image/svg+xml" } })),
      true,
      null,
    ],
  ] as const)("handles %s without following", async (_case, respond, ok, issue) => {
    const fetcher = vi.fn<typeof fetch>(respond);
    const result = await fetchAndValidateLogo(
      new URL("https://media.example.invalid/logo.svg"),
      fetcher,
    );
    expect(result).toMatchObject({ ok, issue });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith("https://media.example.invalid/logo.svg", {
      redirect: "manual",
      signal: expect.any(AbortSignal),
    });
  });

  it.each([
    ["an IPv4 loopback literal", "https://127.0.0.1/logo.svg"],
    ["a link-local literal", "https://169.254.169.254/logo.svg"],
    ["an IPv6 literal", "https://[::1]/logo.svg"],
    ["an IPv4-mapped IPv6 literal", "https://[::ffff:127.0.0.1]/logo.svg"],
    ["a non-443 port", "https://media.example.invalid:8443/logo.svg"],
    ["a non-HTTPS scheme", "http://media.example.invalid/logo.svg"],
    ["URL credentials", "https://user:pass@media.example.invalid/logo.svg"],
    ["localhost", "https://localhost/logo.svg"],
    ["a single-label hostname", "https://intranet/logo.svg"],
    ["a .local hostname", "https://media.local/logo.svg"],
    ["a .internal hostname", "https://media.internal/logo.svg"],
    ["a .localhost hostname", "https://media.localhost/logo.svg"],
  ] as const)("refuses %s without issuing an outbound fetch", async (_label, href) => {
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(logo, { headers: { "content-type": "image/svg+xml" } })),
    );
    const result = await fetchAndValidateLogo(new URL(href), fetcher);
    expect(result.ok).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a style attribute with CSS escapes",
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Mark</title><rect width="10" height="10" style="fill: \\000075rl(https://assets.example.invalid/x.png)"/></svg>',
    ],
    [
      "a style attribute with image-set",
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Mark</title><rect width="10" height="10" style=\'background-image: image-set("https://assets.example.invalid/x.png" 1x)\'/></svg>',
    ],
    [
      "a protocol-relative xml:base attribute",
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" xml:base="//assets.example.invalid/"><title>Mark</title><rect width="10" height="10"/></svg>',
    ],
  ] as const)("rejects fetched SVG containing %s", async (_label, body) => {
    const result = await fetchAndValidateLogo(
      new URL("https://media.example.invalid/logo.svg"),
      () => Promise.resolve(new Response(body, { headers: { "content-type": "image/svg+xml" } })),
    );
    expect(result.ok).toBe(false);
  });
});
