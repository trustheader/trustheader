import { describe, expect, it, vi } from "vitest";
import { refreshEnrollmentAuthorization } from "../../src/client/domain-management/enrollment.js";

describe("bounded enrollment DNS refresh through the existing verify route", () => {
  const domain = "mail.example.invalid";
  function fixture(status = "published") {
    let observed = "missing";
    const request = vi.fn(async (path, options) => {
      if (options.method === "POST") observed = status;
      return { domain: { domain, health: { externalAuthorization: { status: observed } } } };
    });
    const controller = new AbortController();
    return {
      domain,
      publication: { status: "published" },
      request,
      signal: controller.signal,
      controller,
      isCurrent: () => true,
      onDetail: vi.fn(),
      wait: vi.fn(async () => {}),
    };
  }
  it("refreshes the real snapshot mutation before reading detail, not repeated stale GET", async () => {
    const f = fixture();
    await refreshEnrollmentAuthorization(f);
    expect(f.request.mock.calls.map(([path, options]) => [path, options.method ?? "GET"])).toEqual([
      [`/api/v1/domains/${domain}/verify`, "POST"],
      [`/api/v1/domains/${domain}`, "GET"],
    ]);
    expect(f.onDetail).toHaveBeenCalledWith(
      expect.objectContaining({ health: { externalAuthorization: { status: "published" } } }),
    );
  });
  it("bounds propagation checks to three and never changes provider evidence", async () => {
    const f = fixture("missing");
    await refreshEnrollmentAuthorization(f);
    expect(f.request).toHaveBeenCalledTimes(6);
    expect(f.wait.mock.calls.map(([delay]) => delay)).toEqual([1000, 3000]);
    expect(f.publication.status).toBe("published");
    expect(f.onDetail.mock.calls.at(-1)[0].health.externalAuthorization.status).toBe("missing");
  });
  it.each(["denied", "unavailable", "not-required", "withdrawn", undefined])(
    "never invents publishing for %s",
    async (status) => {
      const f = fixture();
      f.publication = { status };
      await refreshEnrollmentAuthorization(f);
      expect(f.request).not.toHaveBeenCalled();
    },
  );
  it.each(["abort", "navigate", "user-action"])(
    "ignores in-flight completion after %s",
    async (reason) => {
      const f = fixture();
      let current = true;
      f.isCurrent = () => current;
      f.request.mockImplementationOnce(async () => {
        if (reason === "abort") f.controller.abort();
        else current = false;
        return {};
      });
      await refreshEnrollmentAuthorization(f);
      expect(f.request).toHaveBeenCalledTimes(1);
      expect(f.onDetail).not.toHaveBeenCalled();
    },
  );
  it("rejects another domain response instead of applying it", async () => {
    const f = fixture();
    f.request.mockResolvedValue({ domain: { domain: "other.example.invalid" } });
    await expect(refreshEnrollmentAuthorization(f)).rejects.toThrow("invalid");
    expect(f.onDetail).not.toHaveBeenCalled();
  });
});
