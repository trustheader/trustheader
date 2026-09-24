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
});
