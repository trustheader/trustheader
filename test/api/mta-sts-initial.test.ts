import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/mta-sts-initial";
import type {
  MtaStsInitialPolicyView,
  MtaStsInitialPreparationService,
} from "../../src/mta-sts/initial-preparation";
import {
  MtaStsInitialConsistencyError,
  MtaStsInitialDomainNotFoundError,
  MtaStsInitialInactiveDomainError,
  MtaStsInitialMxUnavailableError,
  MtaStsInitialMxValidationError,
  MtaStsInitialPublicationRequiredError,
  MtaStsInitialReadableIncumbentError,
  MtaStsInitialRefreshConflictError,
  MtaStsInitialStaleRevisionError,
  MtaStsInitialWrongModeError,
} from "../../src/mta-sts/initial-preparation";
import type { MtaStsPublicationService } from "../../src/mta-sts/publication";
import { attachAccessAuthorization } from "../../src/security/roles";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: `https://team.${["cloudflareaccess", "com"].join(".")}`,
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("initial MTA-STS preparation API", () => {
  it.each(["admin", "operator"] as const)(
    "allows a resolved %s to enforce without a readable incumbent",
    async (role) => {
      const service = preparationService();
      const response = await handle(
        request("PUT", { confirmation: "enforce-without-readable-incumbent", maxAge: 43_200 }),
        { ...dependencies(role), initialMtaSts: service },
      );

      expect(response?.status).toBe(200);
      expect(service.enforceWithoutReadableIncumbent).toHaveBeenCalledWith(
        "tenant-a",
        "example.invalid",
        43_200,
      );
      await expect(response?.json()).resolves.toMatchObject({ data: { enforced: true } });
    },
  );

  it("rejects first-time enforcement for an unauthorised role before consulting the service", async () => {
    const service = preparationService();
    const response = await handle(
      request("PUT", { confirmation: "enforce-without-readable-incumbent", maxAge: 43_200 }),
      { ...dependencies("viewer"), initialMtaSts: service },
    );

    expect(response?.status).toBe(403);
    expect(service.enforceWithoutReadableIncumbent).not.toHaveBeenCalled();
  });

  it("returns a specific refusal when a readable incumbent exists", async () => {
    const service = preparationService({
      enforceWithoutReadableIncumbent: vi.fn(() =>
        Promise.reject(new MtaStsInitialReadableIncumbentError()),
      ),
    });
    const response = await handle(
      request("PUT", { confirmation: "enforce-without-readable-incumbent", maxAge: 43_200 }),
      { ...dependencies("operator"), initialMtaSts: service },
    );

    expect(response?.status).toBe(422);
    await expect(response?.json()).resolves.toMatchObject({
      error: {
        message: "A readable incumbent MTA-STS policy exists; use the incumbent-parity path",
      },
    });
  });

  it.each(["admin", "operator"] as const)("allows a resolved %s to prepare", async (role) => {
    const service = preparationService();
    const response = await handle(request("PUT", { confirmation: "prepare-testing-policy" }), {
      ...dependencies(role),
      initialMtaSts: service,
    });

    expect(response?.status).toBe(200);
    expect(service.prepare).toHaveBeenCalledWith("tenant-a", "example.invalid");
    await expect(response?.json()).resolves.toMatchObject({
      data: {
        state: "prepared",
        created: true,
        policy: { id: "0123456789abcdef" },
      },
    });
  });

  it.each(["admin", "operator"] as const)(
    "allows a resolved %s to refresh with an expected id",
    async (role) => {
      const service = preparationService();
      const response = await handle(
        request("PUT", {
          confirmation: "refresh-testing-policy",
          expectedPolicyId: "0123456789abcdef",
          expectedRevision: 1,
          maxAge: 86_401,
        }),
        { ...dependencies(role), initialMtaSts: service },
      );

      expect(response?.status).toBe(200);
      expect(service.refresh).toHaveBeenCalledWith(
        "tenant-a",
        "example.invalid",
        "0123456789abcdef",
        1,
        86_401,
      );
      await expect(response?.json()).resolves.toMatchObject({
        data: {
          state: "prepared",
          refreshed: true,
          policy: { id: "0123456789abcdef" },
        },
      });
    },
  );

  it.each([
    ["enforce-before-first-publication", "enforceBeforeFirstPublication", "enforced"],
    ["set-enforce-max-age", "setEnforceMaxAge", "changed"],
  ] as const)(
    "routes %s through the revision-bound max_age service seam",
    async (confirmation, method, resultKey) => {
      const service = preparationService();
      const response = await handle(
        request("PUT", {
          confirmation,
          expectedPolicyId: "0123456789abcdef",
          expectedRevision: 1,
          maxAge: 43_200,
        }),
        { ...dependencies("operator"), initialMtaSts: service },
      );
      expect(response?.status).toBe(200);
      expect(service[method]).toHaveBeenCalledWith(
        "tenant-a",
        "example.invalid",
        "0123456789abcdef",
        1,
        43_200,
      );
      await expect(response?.json()).resolves.toMatchObject({ data: { [resultKey]: true } });
    },
  );

  it.each([
    ["admin", "promote-to-enforce", "promote"],
    ["operator", "promote-to-enforce", "promote"],
    ["admin", "revert-to-testing", "revert"],
    ["operator", "revert-to-testing", "revert"],
  ] as const)(
    "allows a resolved %s to %s through the existing resource",
    async (role, confirmation, method) => {
      const service = preparationService();
      const response = await handle(
        request("PUT", {
          confirmation,
          expectedPolicyId: "0123456789abcdef",
          expectedRevision: 1,
        }),
        { ...dependencies(role), initialMtaSts: service },
      );
      expect(response?.status).toBe(200);
      expect(service[method]).toHaveBeenCalledWith(
        "tenant-a",
        "example.invalid",
        "0123456789abcdef",
        1,
      );
    },
  );

  it.each(["viewer", "unresolved", "claimed-admin"] as const)(
    "rejects %s without consulting preparation",
    async (role) => {
      const service = preparationService();
      const response = await handle(request("PUT", { confirmation: "prepare-testing-policy" }), {
        ...dependencies(role),
        initialMtaSts: service,
      });

      expect(response?.status).toBe(403);
      expect(service.prepare).not.toHaveBeenCalled();
    },
  );

  it("rejects viewer refresh before consulting the service", async () => {
    const service = preparationService();
    const response = await handle(
      request("PUT", {
        confirmation: "refresh-testing-policy",
        expectedPolicyId: "0123456789abcdef",
        maxAge: 86_401,
      }),
      { ...dependencies("viewer"), initialMtaSts: service },
    );

    expect(response?.status).toBe(403);
    expect(service.refresh).not.toHaveBeenCalled();
  });

  it.each(["admin", "operator"] as const)(
    "allows a resolved %s to confirm live discovery publication",
    async (role) => {
      const service = preparationService();
      const response = await handle(
        request("PUT", {
          confirmation: "confirm-testing-policy",
          expectedPolicyId: "0123456789abcdef",
          expectedRevision: 1,
        }),
        { ...dependencies(role), initialMtaSts: service },
      );

      expect(response?.status).toBe(200);
      expect(service.confirmPublished).toHaveBeenCalledWith(
        "tenant-a",
        "example.invalid",
        "0123456789abcdef",
        1,
      );
      await expect(response?.json()).resolves.toMatchObject({
        data: { state: "prepared", confirmed: true, discovery: "published" },
      });
    },
  );

  it("publishes the exact pending revision through the mounted product service", async () => {
    const pending = preparedView();
    if (pending.policy === undefined) throw new Error("prepared test policy is missing");
    const published = {
      ...pending,
      discovery: "published" as const,
      policy: { ...pending.policy, publishedAt: "2026-09-20T09:30:00.000Z" },
    };
    const service = preparationService({
      load: vi
        .fn<MtaStsInitialPreparationService["load"]>()
        .mockResolvedValueOnce(pending)
        .mockResolvedValueOnce(published),
    });
    const publication = publicationService();

    const response = await handle(
      request("PUT", {
        confirmation: "publish-policy",
        expectedPolicyId: "0123456789abcdef",
        expectedRevision: 1,
      }),
      {
        ...dependencies("operator"),
        initialMtaSts: service,
        mtaStsPublication: publication,
      },
    );

    expect(response?.status).toBe(200);
    expect(publication.retry).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      "0123456789abcdef",
      1,
    );
    await expect(response?.json()).resolves.toMatchObject({
      data: {
        state: "prepared",
        discovery: "published",
        publication: "published",
        published: true,
      },
    });
  });

  it("fails closed when the product publication service is not mounted", async () => {
    const service = preparationService();
    const response = await handle(
      request("PUT", {
        confirmation: "publish-policy",
        expectedPolicyId: "0123456789abcdef",
        expectedRevision: 1,
      }),
      { ...dependencies("operator"), initialMtaSts: service },
    );

    expect(response?.status).toBe(503);
    expect(service.load).not.toHaveBeenCalled();
  });

  it("allows authenticated GET and reports an absent policy without requiring mutation authority", async () => {
    const service = preparationService({
      load: vi.fn(() =>
        Promise.resolve({
          state: "absent" as const,
          domain: "example.invalid",
        }),
      ),
    });
    const response = await handle(request("GET"), {
      ...dependencies("unresolved"),
      initialMtaSts: service,
    });

    expect(response?.status).toBe(200);
    expect(service.load).toHaveBeenCalledWith("tenant-a", "example.invalid");
    await expect(response?.json()).resolves.toMatchObject({
      data: { state: "absent" },
    });
  });

  it("rejects a stale revision request before preparation mutation", async () => {
    const service = preparationService({
      refresh: vi.fn(() => Promise.reject(new MtaStsInitialRefreshConflictError())),
    });
    const response = await handle(
      request("PUT", {
        confirmation: "refresh-testing-policy",
        expectedPolicyId: "0123456789abcdef",
        expectedRevision: 2,
        maxAge: 86401,
      }),
      { ...dependencies("operator"), initialMtaSts: service },
    );
    expect(response?.status).toBe(409);
  });

  it("accepts only the bounded confirmation object", async () => {
    const service = preparationService();
    for (const body of [
      undefined,
      {},
      { confirmation: "prepare-testing-policy", mode: "enforce" },
      { confirmation: "publish-policy" },
      { confirmation: "prepare-testing-policy", confirmationAgain: true },
      { confirmation: "refresh-testing-policy" },
      { confirmation: "confirm-testing-policy" },
      {
        confirmation: "promote-to-enforce",
        expectedPolicyId: "0123456789abcdef",
        expectedRevision: 1,
        maxAge: 86400,
      },
      {
        confirmation: "revert-to-testing",
        expectedPolicyId: "0123456789abcdef",
        expectedRevision: 1,
        maxAge: 86400,
      },
      {
        confirmation: "enforce-before-first-publication",
        expectedPolicyId: "0123456789abcdef",
        expectedRevision: 1,
      },
      {
        confirmation: "set-enforce-max-age",
        expectedPolicyId: "0123456789abcdef",
        expectedRevision: 1,
        maxAge: 299,
      },
      { confirmation: "enforce-without-readable-incumbent", maxAge: 299 },
      {
        confirmation: "set-enforce-max-age",
        expectedPolicyId: "0123456789abcdef",
        expectedRevision: 1,
        maxAge: 43_200,
        extra: true,
      },
      {
        confirmation: "refresh-testing-policy",
        expectedPolicyId: "not-an-id",
        maxAge: 86_401,
      },
      {
        confirmation: "refresh-testing-policy",
        expectedPolicyId: "0123456789abcdef",
        maxAge: 0,
      },
      [],
    ]) {
      const response = await handle(request("PUT", body), {
        ...dependencies("operator"),
        initialMtaSts: service,
      });
      expect(response?.status).toBe(400);
    }
    const duplicate = await handle(
      new Request(url(), {
        method: "PUT",
        headers: {
          ...headers(),
          "content-type": "application/json",
        },
        body: '{"confirmation":"prepare-testing-policy","confirmation":"prepare-testing-policy"}',
      }),
      { ...dependencies("operator"), initialMtaSts: service },
    );
    expect(duplicate?.status).toBe(400);
    const duplicateRefreshField = await handle(
      new Request(url(), {
        method: "PUT",
        headers: { ...headers(), "content-type": "application/json" },
        body: '{"confirmation":"refresh-testing-policy","expectedPolicyId":"0123456789abcdef","expected\\u0050olicyId":"0123456789abcdef","maxAge":86401}',
      }),
      { ...dependencies("operator"), initialMtaSts: service },
    );
    expect(duplicateRefreshField?.status).toBe(400);
    expect(service.prepare).not.toHaveBeenCalled();
    expect(service.refresh).not.toHaveBeenCalled();
    expect(service.confirmPublished).not.toHaveBeenCalled();
    expect(service.promote).not.toHaveBeenCalled();
    expect(service.revert).not.toHaveBeenCalled();
    expect(service.enforceWithoutReadableIncumbent).not.toHaveBeenCalled();
  });

  it("rejects oversized, misframed, and invalid UTF-8 confirmation bodies", async () => {
    const service = preparationService();
    const oversized = `{"confirmation":"prepare-testing-policy"}${" ".repeat(500)}`;
    const oversizedResponse = await handle(
      new Request(url(), {
        method: "PUT",
        headers: {
          ...headers(),
          "content-type": "application/json",
          "content-length": String(new TextEncoder().encode(oversized).byteLength),
        },
        body: oversized,
      }),
      { ...dependencies("operator"), initialMtaSts: service },
    );
    expect(oversizedResponse?.status).toBe(400);

    const validBody = JSON.stringify({
      confirmation: "prepare-testing-policy",
    });
    const misframedResponse = await handle(
      new Request(url(), {
        method: "PUT",
        headers: {
          ...headers(),
          "content-type": "application/json",
          "content-length": "1",
        },
        body: validBody,
      }),
      { ...dependencies("operator"), initialMtaSts: service },
    );
    expect(misframedResponse?.status).toBe(400);

    const encoded = new Uint8Array([...new TextEncoder().encode(validBody), 0xff]);
    const invalidUtf8Response = await handle(
      new Request(url(), {
        method: "PUT",
        headers: {
          ...headers(),
          "content-type": "application/json",
          "content-length": String(encoded.byteLength),
        },
        body: encoded,
      }),
      { ...dependencies("operator"), initialMtaSts: service },
    );
    expect(invalidUtf8Response?.status).toBe(400);
    expect(service.prepare).not.toHaveBeenCalled();
  });

  it("rejects query strings before consulting the service", async () => {
    const service = preparationService();
    const query = await handle(new Request(url() + "?extra=true", { headers: headers() }), {
      ...dependencies("operator"),
      initialMtaSts: service,
    });
    expect(query?.status).toBe(400);
    expect(service.load).not.toHaveBeenCalled();
  });

  it.each([
    [new MtaStsInitialDomainNotFoundError(), 404],
    [new MtaStsInitialInactiveDomainError(), 409],
    [new MtaStsInitialConsistencyError(), 409],
    [new MtaStsInitialMxValidationError(), 422],
    [new MtaStsInitialMxUnavailableError(), 503],
    [new MtaStsInitialWrongModeError(), 409],
    [new MtaStsInitialStaleRevisionError(), 409],
    [new MtaStsInitialPublicationRequiredError(), 409],
  ] as const)("maps %s to its safe API status", async (error, status) => {
    const service = preparationService({
      prepare: vi.fn(() => Promise.reject(error)),
    });
    const response = await handle(request("PUT", { confirmation: "prepare-testing-policy" }), {
      ...dependencies("operator"),
      initialMtaSts: service,
    });

    expect(response?.status).toBe(status);
  });
});

function preparationService(
  overrides: Partial<{
    load: MtaStsInitialPreparationService["load"];
    prepare: MtaStsInitialPreparationService["prepare"];
    refresh: MtaStsInitialPreparationService["refresh"];
    confirmPublished: MtaStsInitialPreparationService["confirmPublished"];
    promote: MtaStsInitialPreparationService["promote"];
    revert: MtaStsInitialPreparationService["revert"];
    enforceWithoutReadableIncumbent: MtaStsInitialPreparationService["enforceWithoutReadableIncumbent"];
    enforceBeforeFirstPublication: MtaStsInitialPreparationService["enforceBeforeFirstPublication"];
    setEnforceMaxAge: MtaStsInitialPreparationService["setEnforceMaxAge"];
  }> = {},
): MtaStsInitialPreparationService {
  const view = preparedView();
  const policy = view.policy;
  if (policy === undefined) throw new Error("prepared test policy is missing");
  return {
    load: overrides.load ?? vi.fn(() => Promise.resolve(view)),
    prepare: overrides.prepare ?? vi.fn(() => Promise.resolve({ view, created: true })),
    refresh: overrides.refresh ?? vi.fn(() => Promise.resolve({ view, refreshed: true })),
    confirmPublished:
      overrides.confirmPublished ??
      vi.fn(() =>
        Promise.resolve({
          view: { ...view, discovery: "published" as const },
          confirmed: true,
        }),
      ),
    promote: overrides.promote ?? vi.fn(() => Promise.resolve({ view, promoted: true })),
    revert: overrides.revert ?? vi.fn(() => Promise.resolve({ view, reverted: true })),
    enforceWithoutReadableIncumbent:
      overrides.enforceWithoutReadableIncumbent ??
      vi.fn(() =>
        Promise.resolve({
          view: { ...view, policy: { ...policy, mode: "enforce" as const } },
          enforced: true,
        }),
      ),
    enforceBeforeFirstPublication:
      overrides.enforceBeforeFirstPublication ??
      vi.fn(() => Promise.resolve({ view, enforced: true })),
    setEnforceMaxAge:
      overrides.setEnforceMaxAge ?? vi.fn(() => Promise.resolve({ view, changed: true })),
  };
}

function preparedView(): MtaStsInitialPolicyView {
  return {
    state: "prepared",
    domain: "example.invalid",
    discovery: "pending",
    policy: {
      id: "0123456789abcdef",
      mode: "testing",
      mx: ["mx.example.invalid"],
      maxAge: 86400,
      body: "version: STSv1\r\nmode: testing\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n",
      createdAt: "2026-09-14T12:00:00.000Z",
      publishedAt: null,
      revision: 1,
    },
  };
}

function publicationService(): MtaStsPublicationService {
  return {
    publish: vi.fn(() => Promise.resolve({ status: "published" as const })),
    retry: vi.fn(() => Promise.resolve({ status: "published" as const })),
    rollback: vi.fn(() => Promise.resolve({ status: "published" as const })),
    beginRemoval: vi.fn(() => Promise.resolve({ status: "published" as const })),
    finalizeRemoval: vi.fn(() => Promise.resolve({ status: "removed" as const })),
  };
}

function dependencies(role: "admin" | "operator" | "viewer" | "unresolved" | "claimed-admin") {
  const identityKey = `${role}@example.invalid`;
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => {
        if (role === "unresolved" || role === "claimed-admin") {
          return Promise.resolve({ email: identityKey, role: "admin" });
        }
        return Promise.resolve(
          attachAccessAuthorization(
            { email: identityKey },
            {
              identityKey,
              role,
              source: "identity-role",
              bootstrapOpen: false,
            },
          ),
        );
      }),
    },
    tenantId: "tenant-a",
    reports: {},
  } as unknown as ApiHandlerDependencies;
}

function request(method: "GET" | "PUT", body?: unknown): Request {
  const serialized = body === undefined ? undefined : JSON.stringify(body);
  return new Request(url(), {
    method,
    headers: {
      ...headers(),
      ...(serialized === undefined
        ? {}
        : {
            "content-type": "application/json",
            "content-length": String(serialized.length),
          }),
    },
    ...(serialized === undefined ? {} : { body: serialized }),
  });
}

function headers(): HeadersInit {
  return { "cf-access-jwt-assertion": "verified-by-test-double" };
}

function url(): string {
  return "https://dashboard.example.invalid/api/v1/domains/example.invalid/mta-sts";
}
