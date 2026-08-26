import { describe, expect, it } from "vitest";

import { createDomainProbeRequestCoordinator } from "../../src/client/domain-probe.jsx";

describe("domain probe request coordination", () => {
  it("ignores a deferred response after navigation to another domain", async () => {
    const first = deferred();
    const second = deferred();
    const coordinator = createDomainProbeRequestCoordinator(
      sequentialRequest(first.promise, second.promise),
    );

    const oldDomain = coordinator.load("old.example.invalid");
    const newDomain = coordinator.load("new.example.invalid");
    second.resolve(successResponse("new.example.invalid"));
    await expect(newDomain).resolves.toMatchObject({
      current: true,
      data: { domain: "new.example.invalid" },
    });
    first.resolve(successResponse("old.example.invalid"));
    await expect(oldDomain).resolves.toEqual({ current: false });
  });
});

function successResponse(domain) {
  return Response.json({
    status: "ok",
    data: { domain, address: null, results: [] },
  });
}

function sequentialRequest(...responses) {
  let index = 0;
  return () => responses[index++];
}

function deferred() {
  let resolve;
  const promise = new Promise((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}
