import { describe, expect, it, vi } from "vitest";

import { authenticatedSmoke } from "../../scripts/ci/authenticated-smoke.mjs";

describe("post-deploy authenticated smoke", () => {
  it.each(["E2E_BASE_URL", "CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET"])(
    "fails closed when %s is absent",
    async (missing) => {
      const environment = {
        E2E_BASE_URL: "https://dashboard.example.invalid",
        E2E_ALLOWED_ORIGIN: "https://dashboard.example.invalid",
        CF_ACCESS_CLIENT_ID: "client-id",
        CF_ACCESS_CLIENT_SECRET: "client-secret",
      };
      delete environment[missing];

      await expect(authenticatedSmoke(environment, vi.fn())).rejects.toThrow(missing);
    },
  );

  it("sends both Access headers to the authenticated domains path without following redirects", async () => {
    const fetcher = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));

    await expect(
      authenticatedSmoke(
        {
          E2E_BASE_URL: "https://dashboard.example.invalid",
          E2E_ALLOWED_ORIGIN: "https://dashboard.example.invalid",
          CF_ACCESS_CLIENT_ID: "client-id",
          CF_ACCESS_CLIENT_SECRET: "client-secret",
        },
        fetcher,
      ),
    ).resolves.toEqual({ status: 204 });
    expect(fetcher).toHaveBeenCalledWith(
      "https://dashboard.example.invalid/api/v1/domains",
      expect.objectContaining({
        redirect: "manual",
        headers: {
          "CF-Access-Client-Id": "client-id",
          "CF-Access-Client-Secret": "client-secret",
        },
      }),
    );
  });

  it("refuses to send Access credentials when the configured origin is not pinned", async () => {
    const fetcher = vi.fn();

    await expect(
      authenticatedSmoke(
        {
          E2E_BASE_URL: "https://unexpected.example.invalid",
          E2E_ALLOWED_ORIGIN: "https://dashboard.example.invalid",
          CF_ACCESS_CLIENT_ID: "client-id",
          CF_ACCESS_CLIENT_SECRET: "client-secret",
        },
        fetcher,
      ),
    ).rejects.toThrow("allowed origin");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([199, 300, 401, 500])(
    "rejects HTTP %s without reading the response body",
    async (status) => {
      const text = vi.fn(() => Promise.reject(new Error("body must not be read")));
      const fetcher = vi.fn(() => Promise.resolve({ ok: false, status, text }));

      await expect(
        authenticatedSmoke(
          {
            E2E_BASE_URL: "https://dashboard.example.invalid",
            E2E_ALLOWED_ORIGIN: "https://dashboard.example.invalid",
            CF_ACCESS_CLIENT_ID: "client-id",
            CF_ACCESS_CLIENT_SECRET: "client-secret",
          },
          fetcher,
        ),
      ).rejects.toThrow(`HTTP ${status}`);
      expect(text).not.toHaveBeenCalled();
    },
  );
});
