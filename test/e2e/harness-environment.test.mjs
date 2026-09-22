import { describe, expect, it } from "vitest";

import { readHarnessEnvironment } from "../../e2e/harness-environment.mjs";

describe("browser harness environment", () => {
  it("allows plain HTTP only for the loopback local proof target", () => {
    expect(
      readHarnessEnvironment({
        E2E_BASE_URL: "http://127.0.0.1:8787",
        CF_ACCESS_CLIENT_ID: "synthetic-local-client",
        CF_ACCESS_CLIENT_SECRET: "synthetic-local-secret",
        E2E_LOCAL_ACCESS_ASSERTION: "synthetic-local-assertion",
      }),
    ).toMatchObject({
      baseURL: "http://127.0.0.1:8787/",
      accessHeaders: {
        "cf-access-jwt-assertion": "synthetic-local-assertion",
      },
    });
  });

  it("rejects plain HTTP for a non-loopback target", () => {
    expect(() =>
      readHarnessEnvironment({
        E2E_BASE_URL: "http://app.example.invalid",
        CF_ACCESS_CLIENT_ID: "synthetic-client",
        CF_ACCESS_CLIENT_SECRET: "synthetic-secret",
      }),
    ).toThrow("Browser harness requires E2E_BASE_URL to use HTTPS.");
  });
});
