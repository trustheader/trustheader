import { describe, expect, it, vi } from "vitest";

import { verifyEnvironmentIsolation } from "../../scripts/ci/verify-environment-isolation.mjs";

const staging = `${"a".repeat(40)}-staging`;
const environment = {
  E2E_BASE_URL: "https://dashboard.example.invalid",
  CF_ACCESS_CLIENT_ID: "client-id",
  CF_ACCESS_CLIENT_SECRET: "client-secret",
};

describe("environment isolation workflow verifier", () => {
  it("creates and independently reads back exact present state", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(staging, true))
      .mockResolvedValueOnce(jsonResponse(staging, true));

    await expect(
      verifyEnvironmentIsolation({ arguments: ["create", staging], environment, fetchImpl }),
    ).resolves.toEqual({ status: "present" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: "POST" });
    expect(fetchImpl.mock.calls[1][0].searchParams.get("marker")).toBe(staging);
  });

  it("removes and independently reads back exact absence", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(staging, false))
      .mockResolvedValueOnce(jsonResponse(staging, false));

    await expect(
      verifyEnvironmentIsolation({ arguments: ["remove", staging], environment, fetchImpl }),
    ).resolves.toEqual({ status: "removed" });
    expect(fetchImpl.mock.calls.map((call) => call[1].method)).toEqual(["DELETE", "GET"]);
  });

  it("tears down only after confirming both environment markers", async () => {
    const production = `${"b".repeat(40)}-production`;
    const firstRun = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(staging, true))
      .mockResolvedValueOnce(jsonResponse(production, false))
      .mockResolvedValueOnce(jsonResponse(staging, false))
      .mockResolvedValueOnce(jsonResponse(staging, false));

    await expect(
      verifyEnvironmentIsolation({
        arguments: ["teardown", staging, production],
        environment,
        fetchImpl: firstRun,
      }),
    ).resolves.toEqual({ status: "removed" });
    expect(firstRun.mock.calls.map((call) => call[1].method)).toEqual([
      "GET",
      "GET",
      "DELETE",
      "GET",
    ]);

    const retired = vi.fn(() => Promise.resolve(new Response("Not found", { status: 404 })));
    await expect(
      verifyEnvironmentIsolation({
        arguments: ["teardown", staging, production],
        environment,
        fetchImpl: retired,
      }),
    ).rejects.toThrow("returned 404, expected 200");
    expect(retired).toHaveBeenCalledOnce();

    const fallback = vi.fn(() =>
      Promise.resolve(
        new Response("<!doctype html><title>Dashboard</title>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      ),
    );
    await expect(
      verifyEnvironmentIsolation({
        arguments: ["teardown", staging, production],
        environment,
        fetchImpl: fallback,
      }),
    ).rejects.toThrow("did not return JSON");
  });

  it("proves a pre-deployment 404 without accepting authentication failures", async () => {
    const found = vi.fn(() => Promise.resolve(new Response("Not found", { status: 404 })));
    await expect(
      verifyEnvironmentIsolation({
        arguments: ["not-found", staging],
        environment,
        fetchImpl: found,
      }),
    ).resolves.toEqual({ status: "not-found" });

    const denied = vi.fn(() => Promise.resolve(new Response("Access denied", { status: 403 })));
    await expect(
      verifyEnvironmentIsolation({
        arguments: ["not-found", staging],
        environment,
        fetchImpl: denied,
      }),
    ).rejects.toThrow("returned 403, expected 404");
  });

  it("allows an exact marker state from a previously deployed proof route", async () => {
    const present = vi.fn(() => Promise.resolve(jsonResponse(staging, true)));
    await expect(
      verifyEnvironmentIsolation({
        arguments: ["not-found-or-present", staging],
        environment,
        fetchImpl: present,
      }),
    ).resolves.toEqual({ status: "present" });

    const absent = vi.fn(() => Promise.resolve(jsonResponse(staging, false)));
    await expect(
      verifyEnvironmentIsolation({
        arguments: ["not-found-or-present", staging],
        environment,
        fetchImpl: absent,
      }),
    ).resolves.toEqual({ status: "absent" });

    const inconsistent = vi.fn(() =>
      Promise.resolve(
        Response.json({
          data: {
            marker: staging,
            state: { database: true, storage: false },
            secrets: { sameEnvironment: "readable", oppositeEnvironment: "unbound" },
          },
        }),
      ),
    );
    await expect(
      verifyEnvironmentIsolation({
        arguments: ["not-found-or-present", staging],
        environment,
        fetchImpl: inconsistent,
      }),
    ).rejects.toThrow("required state");
  });

  it("recognises the authenticated SPA fallback as a not-yet-deployed proof route", async () => {
    const fallback = vi.fn(() =>
      Promise.resolve(
        new Response("<!doctype html><title>Dashboard</title>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      ),
    );

    await expect(
      verifyEnvironmentIsolation({
        arguments: ["not-found-or-present", staging],
        environment,
        fetchImpl: fallback,
      }),
    ).resolves.toEqual({ status: "not-found" });

    const unexpected = vi.fn(() =>
      Promise.resolve(
        new Response("unexpected", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      ),
    );
    await expect(
      verifyEnvironmentIsolation({
        arguments: ["not-found-or-present", staging],
        environment,
        fetchImpl: unexpected,
      }),
    ).rejects.toThrow("did not return JSON");
  });

  it("fails closed on malformed markers, unsafe origins and incomplete state", async () => {
    await expect(
      verifyEnvironmentIsolation({ arguments: ["present", "not-a-marker"], environment }),
    ).rejects.toThrow("usage:");
    await expect(
      verifyEnvironmentIsolation({ arguments: ["present", staging, staging], environment }),
    ).rejects.toThrow("usage:");
    await expect(
      verifyEnvironmentIsolation({
        arguments: ["present", staging],
        environment: { ...environment, E2E_BASE_URL: "http://dashboard.example.invalid" },
      }),
    ).rejects.toThrow("HTTPS origin");
    await expect(
      verifyEnvironmentIsolation({
        arguments: ["present", staging],
        environment,
        fetchImpl: vi.fn(() => Promise.resolve(jsonResponse(staging, false))),
      }),
    ).rejects.toThrow("required state");
  });
});

function jsonResponse(marker, present) {
  return Response.json({
    data: {
      marker,
      state: { database: present, storage: present },
      secrets: { sameEnvironment: "readable", oppositeEnvironment: "unbound" },
    },
  });
}
