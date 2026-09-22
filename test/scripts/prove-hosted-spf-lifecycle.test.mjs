import { describe, expect, it, vi } from "vitest";

import {
  assertFixtureAbsence,
  readHostedSpfProofConfiguration,
  runAbsenceWithRetries,
  runFixtureParentTeardownProof,
  runFixtureSetupProof,
  runFixtureTeardownProof,
  runPublicationProof,
  runUpdateAndStageExitProof,
} from "../../scripts/dev/prove-hosted-spf-lifecycle.mjs";

const TARGET = "h-0123456789abcdef01234567._spf.reports.fixture.example.invalid";
const POLICY_DOMAIN = "customer.fixture.example.invalid";
const INITIAL_OPERATION = "01J6Y2R7N9Q4B8C3D5F6G7H8JK";
const UPDATE_OPERATION = "01J6Y2R7N9Q4B8C3D5F6G7H8KM";
const ADOPTED_PARENT = `v=spf1 include:${TARGET} -all`;

describe("hosted SPF live lifecycle proof harness", () => {
  it("fails closed unless the fixture parent is explicitly allowlisted", () => {
    expect(() => readHostedSpfProofConfiguration(environment())).toThrow(
      /PARENT_ALLOWLIST is required/u,
    );
    expect(() =>
      readHostedSpfProofConfiguration(
        environment({
          HOSTED_SPF_PROOF_PARENT_ALLOWLIST: "customer.example.invalid",
        }),
      ),
    ).toThrow(/fixture parent/u);
  });

  it("rejects a non-fixture parent, a reused operation id, and equal source updates", () => {
    expect(() =>
      readHostedSpfProofConfiguration(
        environment({
          HOSTED_SPF_PROOF_PARENT_ALLOWLIST: "customer.example.invalid",
        }),
      ),
    ).toThrow(/fixture parent/u);
    expect(() =>
      readHostedSpfProofConfiguration(
        environment({
          HOSTED_SPF_PROOF_PARENT_ALLOWLIST: POLICY_DOMAIN,
          HOSTED_SPF_PROOF_UPDATE_OPERATION_ID: INITIAL_OPERATION,
        }),
      ),
    ).toThrow(/distinct/u);
    expect(() =>
      readHostedSpfProofConfiguration(
        environment({
          HOSTED_SPF_PROOF_PARENT_ALLOWLIST: POLICY_DOMAIN,
          HOSTED_SPF_PROOF_UPDATE_CIDRS: "8.8.8.0/24",
        }),
      ),
    ).toThrow(/different approved source set/u);
    expect(() =>
      readHostedSpfProofConfiguration(
        environment({
          HOSTED_SPF_PROOF_PARENT_ALLOWLIST: POLICY_DOMAIN,
          HOSTED_SPF_PROOF_INITIAL_CIDRS: "8.8.8.0/24,1.1.1.0/24",
          HOSTED_SPF_PROOF_UPDATE_CIDRS: "1.1.1.0/24,8.8.8.0/24",
        }),
      ),
    ).toThrow(/different approved source set/u);
  });

  it("requires two distinct HTTPS resolver hosts for the absence proof", () => {
    const requiredAllowlists = { HOSTED_SPF_PROOF_PARENT_ALLOWLIST: POLICY_DOMAIN };
    expect(() =>
      readHostedSpfProofConfiguration(
        environment({
          ...requiredAllowlists,
          HOSTED_SPF_PROOF_RESOLVER_SECONDARY_URL:
            "http://secondary.fixture.example.invalid/resolve",
        }),
      ),
    ).toThrow(/HTTPS/u);
    expect(() =>
      readHostedSpfProofConfiguration(
        environment({
          ...requiredAllowlists,
          HOSTED_SPF_PROOF_RESOLVER_SECONDARY_URL: "https://primary.fixture.example.invalid/other",
        }),
      ),
    ).toThrow(/distinct hosts/u);
  });

  it("creates and verifies the exact initial fixture parent before publication", async () => {
    const config = readHostedSpfProofConfiguration(
      environment({
        HOSTED_SPF_PROOF_PARENT_ALLOWLIST: POLICY_DOMAIN,
        HOSTED_SPF_PROOF_ACCESS_JWT: undefined,
        HOSTED_SPF_PROOF_ACCESS_CLIENT_ID: "fixture-client.access",
        HOSTED_SPF_PROOF_ACCESS_CLIENT_SECRET: "fixture-secret",
      }),
    );
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse(200, { result: { status: "verified" } }))
      .mockResolvedValueOnce(dnsTxtResponse("v=spf1 -all"))
      .mockResolvedValueOnce(dnsTxtResponse("v=spf1 -all"));

    await expect(runFixtureSetupProof(config, { fetch })).resolves.toEqual({
      policyDomain: POLICY_DOMAIN,
      parentSpfBefore: "v=spf1 -all",
      parentReadBack: { targetName: POLICY_DOMAIN, resolverCount: 2 },
    });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      name: POLICY_DOMAIN,
      type: "TXT",
      value: "v=spf1 -all",
    });
    expect(fetch.mock.calls[0][1].headers).toMatchObject({
      "cf-access-client-id": "fixture-client.access",
      "cf-access-client-secret": "fixture-secret",
    });
    expect(fetch.mock.calls[0][1].headers["cf-access-jwt-assertion"]).toBeUndefined();
  });

  it("rejects partial or competing Access proof credentials", () => {
    const fixture = { HOSTED_SPF_PROOF_PARENT_ALLOWLIST: POLICY_DOMAIN };
    expect(() =>
      readHostedSpfProofConfiguration(
        environment({
          ...fixture,
          HOSTED_SPF_PROOF_ACCESS_JWT: undefined,
          HOSTED_SPF_PROOF_ACCESS_CLIENT_ID: "fixture-client.access",
        }),
      ),
    ).toThrow(/Access authentication/u);
    expect(() =>
      readHostedSpfProofConfiguration(
        environment({
          ...fixture,
          HOSTED_SPF_PROOF_ACCESS_CLIENT_ID: "fixture-client.access",
          HOSTED_SPF_PROOF_ACCESS_CLIENT_SECRET: "fixture-secret",
        }),
      ),
    ).toThrow(/exactly one/u);
  });

  it("publishes, adopts the durable target, and proves replay outcomes retain its active state", async () => {
    const config = readHostedSpfProofConfiguration(
      environment({
        HOSTED_SPF_PROOF_PARENT_ALLOWLIST: POLICY_DOMAIN,
      }),
    );
    const active = view({ activeRevisionId: INITIAL_OPERATION, parentSpfAfter: ADOPTED_PARENT });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse(200, active))
      .mockResolvedValueOnce(dnsTxtResponse("v=spf1 ip4:8.8.8.0/24 -all"))
      .mockResolvedValueOnce(dnsTxtResponse("v=spf1 ip4:8.8.8.0/24 -all"))
      .mockResolvedValueOnce(apiResponse(200, { result: { status: "verified" } }))
      .mockResolvedValueOnce(dnsTxtResponse(ADOPTED_PARENT))
      .mockResolvedValueOnce(dnsTxtResponse(ADOPTED_PARENT))
      .mockResolvedValueOnce(apiResponse(200, active))
      .mockResolvedValueOnce(apiResponse(200, active))
      .mockResolvedValueOnce(apiError(409))
      .mockResolvedValueOnce(apiResponse(200, active));

    await expect(runPublicationProof(config, { fetch })).resolves.toEqual({
      targetName: TARGET,
      adoptedParent: ADOPTED_PARENT,
      activeRevisionId: INITIAL_OPERATION,
      initialTxtValue: "v=spf1 ip4:8.8.8.0/24 -all",
      targetReadBack: { targetName: TARGET, resolverCount: 2 },
      activation: {
        status: "active",
        activeRevisionId: INITIAL_OPERATION,
        failureCode: null,
        lastVerifiedAt: "2026-08-28T00:00:00.000Z",
      },
      identicalReplay: {
        status: "active",
        activeRevisionId: INITIAL_OPERATION,
        failureCode: null,
        lastVerifiedAt: "2026-08-28T00:00:00.000Z",
      },
      projectionReadBack: {
        status: "active",
        activeRevisionId: INITIAL_OPERATION,
        failureCode: null,
        lastVerifiedAt: "2026-08-28T00:00:00.000Z",
      },
      divergentConflict: { status: 409 },
      divergentProjection: {
        status: "active",
        activeRevisionId: INITIAL_OPERATION,
        failureCode: null,
        lastVerifiedAt: "2026-08-28T00:00:00.000Z",
      },
      parentReadBack: { targetName: POLICY_DOMAIN, resolverCount: 2 },
    });
    expect(fetch).toHaveBeenCalledTimes(10);
    expect(fetch.mock.calls[0][1].headers).toMatchObject({
      "cf-access-jwt-assertion": "test-token",
    });
    expect(fetch.mock.calls[0][1].headers.authorization).toBeUndefined();
    const first = JSON.parse(fetch.mock.calls[0][1].body);
    const parentWrite = JSON.parse(fetch.mock.calls[3][1].body);
    const identical = JSON.parse(fetch.mock.calls[6][1].body);
    const divergent = JSON.parse(fetch.mock.calls[8][1].body);
    expect(identical).toEqual(first);
    expect(divergent).toMatchObject({
      operationId: INITIAL_OPERATION,
      sourceCidrs: ["1.1.1.0/24"],
      parentSpfRecords: [ADOPTED_PARENT],
    });
    expect(parentWrite).toEqual({
      name: POLICY_DOMAIN,
      type: "TXT",
      value: ADOPTED_PARENT,
    });
  });

  it("updates only after the authorised parent include, stages portability before teardown, and checks both resolvers", async () => {
    const config = readHostedSpfProofConfiguration(
      environment({
        HOSTED_SPF_PROOF_PARENT_ALLOWLIST: POLICY_DOMAIN,
      }),
    );
    const update = view({
      activeRevisionId: UPDATE_OPERATION,
      txtValue: "v=spf1 ip4:1.1.1.0/24 -all",
      parentSpfAfter: ADOPTED_PARENT,
    });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse(200, view({ parentSpfAfter: ADOPTED_PARENT })))
      .mockResolvedValueOnce(dnsTxtResponse(ADOPTED_PARENT))
      .mockResolvedValueOnce(dnsTxtResponse(ADOPTED_PARENT))
      .mockResolvedValueOnce(apiResponse(200, update))
      .mockResolvedValueOnce(apiResponse(200, update))
      .mockResolvedValueOnce(dnsTxtResponse("v=spf1 ip4:1.1.1.0/24 -all"))
      .mockResolvedValueOnce(dnsTxtResponse("v=spf1 ip4:1.1.1.0/24 -all"))
      .mockResolvedValueOnce(apiResponse(200, update))
      .mockResolvedValueOnce(apiResponse(200, update))
      .mockResolvedValueOnce(
        apiResponse(200, {
          portableRecord: "v=spf1 ip4:1.1.1.0/24 -all",
          cleanupAfter: "2026-09-25T00:00:00.000Z",
        }),
      )
      .mockResolvedValueOnce(apiResponse(200, { result: { status: "verified" } }))
      .mockResolvedValueOnce(dnsTxtResponse("v=spf1 ip4:1.1.1.0/24 -all"))
      .mockResolvedValueOnce(dnsTxtResponse("v=spf1 ip4:1.1.1.0/24 -all"));

    await expect(runUpdateAndStageExitProof(config, { fetch })).resolves.toMatchObject({
      targetName: TARGET,
      activeRevisionId: UPDATE_OPERATION,
      portableRecord: "v=spf1 ip4:1.1.1.0/24 -all",
      rollbackParent: "v=spf1 ip4:1.1.1.0/24 -all",
      parentReadBack: { targetName: POLICY_DOMAIN, resolverCount: 2 },
      targetReadBack: { targetName: TARGET, resolverCount: 2 },
    });
    expect(fetch).toHaveBeenCalledTimes(13);

    const teardownFetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse(200, update))
      .mockResolvedValue(apiResponse(200, { result: { status: "verified" } }));
    await expect(runFixtureTeardownProof(config, { fetch: teardownFetch })).resolves.toEqual({
      targetName: TARGET,
      teardownStatus: "verified",
    });

    const parentTeardownFetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse(200, { result: { status: "verified" } }));
    await expect(
      runFixtureParentTeardownProof(config, { fetch: parentTeardownFetch }),
    ).resolves.toEqual({
      policyDomain: POLICY_DOMAIN,
      teardownStatus: "verified",
    });
    expect(JSON.parse(parentTeardownFetch.mock.calls[0][1].body)).toEqual({
      name: POLICY_DOMAIN,
      type: "TXT",
    });

    const resolverFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ Status: 0, Answer: [] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ Status: 3 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ Status: 0, Answer: [] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ Status: 3 })));
    await expect(assertFixtureAbsence(config, TARGET, { fetch: resolverFetch })).resolves.toEqual({
      hostedTarget: { targetName: TARGET, resolverCount: 2 },
      fixtureParent: { targetName: POLICY_DOMAIN, resolverCount: 2 },
    });
    expect(resolverFetch).toHaveBeenCalledTimes(4);
  });
  it.each(["pending-update", "active-update"])(
    "resumes %s without replacing the reserved update identity",
    async (checkpoint) => {
      const config = readHostedSpfProofConfiguration(
        environment({ HOSTED_SPF_PROOF_PARENT_ALLOWLIST: POLICY_DOMAIN }),
      );
      const updated = view({
        activeRevisionId: UPDATE_OPERATION,
        txtValue: "v=spf1 ip4:1.1.1.0/24 -all",
        parentSpfAfter: ADOPTED_PARENT,
      });
      const before =
        checkpoint === "pending-update"
          ? view({ status: "pending", failureCode: "unavailable", parentSpfAfter: ADOPTED_PARENT })
          : updated;
      let firstRead = true;
      const writes = [];
      const fetch = vi.fn(async (url, init = {}) => {
        if (new URL(url).pathname.includes("hosted-spf")) {
          if (init.method === "GET") {
            const result = firstRead ? before : updated;
            firstRead = false;
            return apiResponse(200, result);
          }
          if (init.method === "PUT") {
            writes.push(JSON.parse(init.body));
            return apiResponse(200, updated);
          }
          return apiResponse(200, {
            portableRecord: updated.txtValue,
            cleanupAfter: "2026-09-25T00:00:00.000Z",
          });
        }
        if (new URL(url).pathname.includes("scratch"))
          return apiResponse(200, { result: { status: "verified" } });
        const name = new URL(url).searchParams.get("name");
        return dnsTxtResponse(
          name === TARGET
            ? updated.txtValue
            : writes.length < 2
              ? ADOPTED_PARENT
              : updated.txtValue,
        );
      });
      await expect(runUpdateAndStageExitProof(config, { fetch })).resolves.toMatchObject({
        activeRevisionId: UPDATE_OPERATION,
      });
      expect(writes.length).toBeGreaterThan(0);
      expect(
        writes.every(
          (body) => body.operationId === UPDATE_OPERATION && body.sourceCidrs[0] === "1.1.1.0/24",
        ),
      ).toBe(true);
    },
  );

  it("does not resume a conflicting pending revision", async () => {
    const config = readHostedSpfProofConfiguration(
      environment({ HOSTED_SPF_PROOF_PARENT_ALLOWLIST: POLICY_DOMAIN }),
    );
    const fetch = vi.fn(async () =>
      apiResponse(
        200,
        view({ status: "pending", failureCode: "conflict", parentSpfAfter: ADOPTED_PARENT }),
      ),
    );
    await expect(runUpdateAndStageExitProof(config, { fetch })).rejects.toThrow(
      /no resumable fixture revision/u,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("threads the injected runtime through the absence phase instead of reaching for a global fetch", async () => {
    const config = readHostedSpfProofConfiguration(
      environment({ HOSTED_SPF_PROOF_PARENT_ALLOWLIST: POLICY_DOMAIN }),
    );
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse(200, view({ activeRevisionId: UPDATE_OPERATION })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ Status: 0, Answer: [] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ Status: 3 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ Status: 0, Answer: [] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ Status: 3 })));

    await expect(runAbsenceWithRetries(config, { fetch })).resolves.toEqual({
      hostedTarget: { targetName: TARGET, resolverCount: 2 },
      fixtureParent: { targetName: POLICY_DOMAIN, resolverCount: 2 },
    });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("retries a transient absence failure using the same injected runtime", async () => {
    const config = readHostedSpfProofConfiguration(
      environment({ HOSTED_SPF_PROOF_PARENT_ALLOWLIST: POLICY_DOMAIN }),
    );
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse(200, view({ activeRevisionId: UPDATE_OPERATION })))
      .mockResolvedValueOnce(dnsTxtResponse("v=spf1 ip4:8.8.8.0/24 -all"))
      .mockImplementation(async () => new Response(JSON.stringify({ Status: 3 })));

    await expect(runAbsenceWithRetries(config, { fetch })).resolves.toEqual({
      hostedTarget: { targetName: TARGET, resolverCount: 2 },
      fixtureParent: { targetName: POLICY_DOMAIN, resolverCount: 2 },
    });
    // The retry path sleeps five seconds between attempts, so this case spends that in real time.
    expect(fetch.mock.calls.every((call) => call[0] instanceof URL)).toBe(true);
  }, 15_000);
});

function environment(overrides = {}) {
  return {
    HOSTED_SPF_PROOF_API_BASE_URL: "https://dashboard.fixture.example.invalid",
    HOSTED_SPF_PROOF_API_HOST_SUFFIX: "fixture.example.invalid",
    HOSTED_SPF_PROOF_ACCESS_JWT: "test-token",
    HOSTED_SPF_PROOF_POLICY_DOMAIN: POLICY_DOMAIN,
    HOSTED_SPF_PROOF_REPORTING_DOMAIN: "reports.fixture.example.invalid",
    HOSTED_SPF_PROOF_PARENT_SPF: "v=spf1 -all",
    HOSTED_SPF_PROOF_INITIAL_CIDRS: "8.8.8.0/24",
    HOSTED_SPF_PROOF_UPDATE_CIDRS: "1.1.1.0/24",
    HOSTED_SPF_PROOF_INITIAL_OPERATION_ID: INITIAL_OPERATION,
    HOSTED_SPF_PROOF_UPDATE_OPERATION_ID: UPDATE_OPERATION,
    HOSTED_SPF_PROOF_RESOLVER_PRIMARY_URL: "https://primary.fixture.example.invalid/resolve",
    HOSTED_SPF_PROOF_RESOLVER_SECONDARY_URL: "https://secondary.fixture.example.invalid/resolve",
    ...overrides,
  };
}

function view(overrides = {}) {
  return {
    policyDomain: POLICY_DOMAIN,
    targetName: TARGET,
    status: "active",
    failureCode: null,
    activeRevisionId: INITIAL_OPERATION,
    txtValue: "v=spf1 ip4:8.8.8.0/24 -all",
    parentSpfAfter: ADOPTED_PARENT,
    lastVerifiedAt: "2026-08-28T00:00:00.000Z",
    ...overrides,
  };
}

function apiResponse(status, data) {
  return new Response(JSON.stringify({ apiVersion: "v1", status: "ok", data }), { status });
}

function apiError(status) {
  return new Response(
    JSON.stringify({
      apiVersion: "v1",
      status: "error",
      error: { code: "conflict", message: "Hosted SPF publication conflicted" },
    }),
    { status },
  );
}

function dnsTxtResponse(value) {
  return new Response(
    JSON.stringify({ Status: 0, Answer: [{ type: 16, data: JSON.stringify(value) }] }),
  );
}
