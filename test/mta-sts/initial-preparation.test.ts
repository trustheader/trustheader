import { describe, expect, it, vi } from "vitest";

import {
  createMtaStsInitialPreparationService,
  MtaStsInitialConsistencyError,
  MtaStsInitialDiscoveryMismatchError,
  MtaStsInitialDomainNotFoundError,
  MtaStsInitialInactiveDomainError,
  MtaStsInitialMxUnavailableError,
  MtaStsInitialMxValidationError,
  MtaStsInitialPublicationRequiredError,
  MtaStsInitialStaleRevisionError,
  MtaStsInitialWrongModeError,
  policyIdFromBody,
  type MtaStsInitialRepositoryState,
} from "../../src/mta-sts/initial-preparation";
import type { MtaStsPolicyVersion } from "../../src/mta-sts/publication";
import type { Resolver } from "../../src/shared/resolver";
import type { MonitoredDomainRow } from "../../src/shared/types";

const domain = "example.invalid";
const tenantId = "tenant-a";
const createdAt = "2026-09-14T12:00:00.000Z";

describe("initial MTA-STS preparation service", () => {
  it("promotes a published testing policy and rolls the exact historical testing body back", async () => {
    const testing = await currentTestingVersion(["mx-live.example.invalid"]);
    const repository = memoryRepository(publishedState(testing));
    const resolver = resolverFor([answer(domain, "10 mx-live.example.invalid")]);
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () => resolver,
      now: vi
        .fn<() => Date>()
        .mockReturnValueOnce(new Date("2026-09-14T13:00:00.000Z"))
        .mockReturnValueOnce(new Date("2026-09-14T14:00:00.000Z")),
    });

    const promoted = await service.promote(tenantId, domain, testing.document.policyId, 1);
    expect(promoted.view).toMatchObject({
      discovery: "pending",
      policy: {
        mode: "enforce",
        mx: ["mx-live.example.invalid"],
        maxAge: testing.document.maxAge,
        body: "version: STSv1\r\nmode: enforce\r\nmx: mx-live.example.invalid\r\nmax_age: 86400\r\n",
      },
    });
    expect(promoted.view.policy?.id).toBe(await policyIdFromBody(promoted.view.policy?.body ?? ""));

    const policy = promoted.view.policy;
    if (policy === undefined) throw new Error("promoted policy missing");
    repository.state = publishedState({
      revision: policy.revision,
      tenantId,
      document: {
        domain,
        policyId: policy.id,
        mode: "enforce",
        mxPatterns: policy.mx,
        maxAge: policy.maxAge,
        body: policy.body,
      },
      createdAt: policy.createdAt,
      publishedAt: "2026-09-14T13:30:00.000Z",
    });
    const reverted = await service.revert(tenantId, domain, policy.id, policy.revision);

    expect(reverted.view).toMatchObject({
      discovery: "pending",
      policy: {
        mode: "testing",
        mx: ["mx-live.example.invalid"],
        maxAge: testing.document.maxAge,
        body: "version: STSv1\r\nmode: testing\r\nmx: mx-live.example.invalid\r\nmax_age: 86400\r\n",
      },
    });
    expect(reverted.view.policy?.id).toBe(await policyIdFromBody(reverted.view.policy?.body ?? ""));
    expect(reverted.view.policy?.id).toBe(testing.document.policyId);
    expect(repository.refreshInitial).toHaveBeenCalledTimes(2);
  });

  it("refuses absent and inactive domains before inspecting or writing policy state", async () => {
    const testing = await currentTestingVersion();
    const absentRepository = memoryRepository(publishedState(testing));
    const absent = createMtaStsInitialPreparationService({
      repository: absentRepository,
      domains: { find: vi.fn(() => Promise.resolve(null)) },
      createResolver: () => resolverFor([answer(domain, "10 mx.example.invalid")]),
    });
    await expect(
      absent.promote(tenantId, domain, testing.document.policyId, 1),
    ).rejects.toBeInstanceOf(MtaStsInitialDomainNotFoundError);
    expect(absentRepository.inspectInitial).not.toHaveBeenCalled();
    expect(absentRepository.refreshInitial).not.toHaveBeenCalled();

    const inactiveRepository = memoryRepository(publishedState(testing));
    const inactive = createMtaStsInitialPreparationService({
      repository: inactiveRepository,
      domains: domainStore(0),
      createResolver: () => resolverFor([answer(domain, "10 mx.example.invalid")]),
    });
    await expect(
      inactive.promote(tenantId, domain, testing.document.policyId, 1),
    ).rejects.toBeInstanceOf(MtaStsInitialInactiveDomainError);
    expect(inactiveRepository.inspectInitial).not.toHaveBeenCalled();
    expect(inactiveRepository.refreshInitial).not.toHaveBeenCalled();
  });

  it("refuses wrong-mode, stale, and unpublished transitions before any policy write", async () => {
    const testing = await currentTestingVersion();
    const cases = [
      [
        "wrong mode",
        publishedState({ ...testing, document: { ...testing.document, mode: "enforce" } }),
        1,
        MtaStsInitialWrongModeError,
      ],
      ["stale revision", publishedState(testing), 2, MtaStsInitialStaleRevisionError],
      [
        "unpublished policy",
        {
          ...publishedState(testing),
          discovery: "pending" as const,
          publicationMarker: `pending:${testing.document.policyId}`,
        },
        1,
        MtaStsInitialPublicationRequiredError,
      ],
    ] as const;
    for (const [name, state, revision, error] of cases) {
      const repository = memoryRepository(state);
      const resolver = resolverFor([answer(domain, "10 mx.example.invalid")]);
      const service = createMtaStsInitialPreparationService({
        repository,
        domains: domainStore(),
        createResolver: () => resolver,
      });
      await expect(
        service.promote(tenantId, domain, testing.document.policyId, revision),
        name,
      ).rejects.toBeInstanceOf(error);
      expect(resolver.query, name).not.toHaveBeenCalled();
      expect(repository.refreshInitial, name).not.toHaveBeenCalled();
    }
  });

  it("allows one concurrent promotion winner and leaves the losing capture without a partial write", async () => {
    const testing = await currentTestingVersion();
    const repository = memoryRepository(publishedState(testing));
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () => resolverFor([answer(domain, "10 mx.example.invalid")]),
      now: () => new Date("2026-09-14T13:00:00.000Z"),
    });
    const outcomes = await Promise.allSettled([
      service.promote(tenantId, domain, testing.document.policyId, 1),
      service.promote(tenantId, domain, testing.document.policyId, 1),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
    expect(repository.state).toMatchObject({
      status: "present",
      discovery: "pending",
      version: { revision: 2, document: { mode: "enforce" } },
    });
  });

  it("refreshes a present testing policy with live MX and a bounded new max age", async () => {
    const template = existingVersion({});
    const current = {
      ...template,
      document: {
        ...template.document,
        policyId: await policyIdFromBody(template.document.body),
      },
    };
    const repository = memoryRepository({
      status: "present",
      version: current,
      discovery: "published",
      publicationMarker: "2026-09-14T12:30:00.000Z",
    });
    const resolver = resolverFor([answer(domain, "10 mx.example.invalid")]);
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () => resolver,
      now: () => new Date("2026-09-14T13:00:00.000Z"),
    });

    const result = await service.refresh(tenantId, domain, current.document.policyId, 1, 86_401);

    expect(result.refreshed).toBe(true);
    expect(result.view).toMatchObject({
      state: "prepared",
      discovery: "pending",
      policy: { mode: "testing", mx: ["mx.example.invalid"], maxAge: 86_401 },
    });
    expect(result.view.policy?.body).toBe(
      "version: STSv1\r\nmode: testing\r\nmx: mx.example.invalid\r\nmax_age: 86401\r\n",
    );
    expect(result.view.policy?.id).toMatch(/^[a-f0-9]{16}$/u);
    expect(result.view.policy?.id).not.toBe(current.document.policyId);
    expect(repository.refreshInitial).toHaveBeenCalledOnce();
  });

  it("preserves the current pair and timestamps when refresh serializes the same body", async () => {
    const template = existingVersion({});
    const current = {
      ...template,
      document: {
        ...template.document,
        policyId: await policyIdFromBody(template.document.body),
      },
    };
    const repository = memoryRepository({
      status: "present",
      version: current,
      discovery: "published",
      publicationMarker: "2026-09-14T12:30:00.000Z",
    });
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () => resolverFor([answer(domain, "10 mx.example.invalid")]),
    });

    const result = await service.refresh(tenantId, domain, current.document.policyId, 1, 86_400);

    expect(result).toEqual({
      view: expect.objectContaining({
        discovery: "published",
        policy: expect.objectContaining({
          id: current.document.policyId,
          createdAt: current.createdAt,
          publishedAt: current.publishedAt,
        }),
      }),
      refreshed: false,
    });
    expect(repository.refreshInitial).not.toHaveBeenCalled();
  });

  it("rejects a storage-pending current policy before resolving MX", async () => {
    const template = existingVersion({});
    const current = {
      ...template,
      document: {
        ...template.document,
        policyId: await policyIdFromBody(template.document.body),
      },
    };
    const repository = memoryRepository({
      status: "present",
      version: current,
      discovery: "pending",
      publicationMarker: `pending:${current.document.policyId}`,
    });
    const resolver = resolverFor([answer(domain, "10 mx.example.invalid")]);
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () => resolver,
    });

    await expect(
      service.refresh(tenantId, domain, current.document.policyId, 1, 86_401),
    ).rejects.toThrow(/conflict/u);
    expect(resolver.query).not.toHaveBeenCalled();
    expect(repository.refreshInitial).not.toHaveBeenCalled();
  });

  it("confirms a pending policy only when live discovery carries its content-addressed id", async () => {
    const template = existingVersion({});
    const current = {
      ...template,
      document: {
        ...template.document,
        policyId: await policyIdFromBody(template.document.body),
      },
    };
    const repository = memoryRepository({
      status: "present",
      version: current,
      discovery: "pending",
      publicationMarker: `pending:${current.document.policyId}`,
    });
    const resolver = resolverFor([
      {
        name: `_mta-sts.${domain}.`,
        type: 16,
        TTL: 300,
        data: `"v=STSv1; id=${current.document.policyId}; future=value;"`,
      },
    ]);
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () => resolver,
      now: () => new Date("2026-09-14T12:30:00.000Z"),
    });

    const result = await service.confirmPublished(tenantId, domain, current.document.policyId, 1);

    expect(result.confirmed).toBe(true);
    expect(result.view).toMatchObject({
      discovery: "published",
      policy: {
        id: current.document.policyId,
        publishedAt: "2026-09-14T12:30:00.000Z",
      },
    });
    expect(repository.confirmInitialPublished).toHaveBeenCalledOnce();
  });

  it("rejects confirmation completion when readback advances to a later same-id revision", async () => {
    const template = existingVersion({});
    const current = {
      ...template,
      document: {
        ...template.document,
        policyId: await policyIdFromBody(template.document.body),
      },
    };
    const repository = memoryRepository({
      status: "present",
      version: current,
      discovery: "pending",
      publicationMarker: `pending:${current.document.policyId}`,
    });
    repository.confirmInitialPublished.mockImplementationOnce(async (_expected, publishedAt) => {
      repository.state = {
        status: "present",
        version: { ...current, revision: 2, publishedAt },
        discovery: "published",
        publicationMarker: publishedAt,
      };
      return "confirmed";
    });
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () =>
        resolverFor([
          {
            name: `_mta-sts.${domain}.`,
            type: 16,
            TTL: 300,
            data: `"v=STSv1; id=${current.document.policyId}"`,
          },
        ]),
      now: () => new Date("2026-09-14T12:30:00.000Z"),
    });

    await expect(
      service.confirmPublished(tenantId, domain, current.document.policyId, 1),
    ).rejects.toBeInstanceOf(MtaStsInitialConsistencyError);
  });

  it("ignores non-MTA-STS TXT records before applying discovery cardinality", async () => {
    const template = existingVersion({});
    const current = {
      ...template,
      document: {
        ...template.document,
        policyId: await policyIdFromBody(template.document.body),
      },
    };
    const repository = memoryRepository({
      status: "present",
      version: current,
      discovery: "pending",
      publicationMarker: `pending:${current.document.policyId}`,
    });
    const resolver = resolverFor([
      {
        name: `_mta-sts.${domain}.`,
        type: 16,
        TTL: 300,
        data: '"unrelated=value"',
      },
      {
        name: `_mta-sts.${domain}.`,
        type: 16,
        TTL: 300,
        data: `"v=STSv1; id=${current.document.policyId}"`,
      },
    ]);
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () => resolver,
    });

    const result = await service.confirmPublished(tenantId, domain, current.document.policyId, 1);

    expect(result.confirmed).toBe(true);
    expect(repository.confirmInitialPublished).toHaveBeenCalledOnce();
  });

  it("treats an authoritative NXDOMAIN discovery response as absent", async () => {
    const template = existingVersion({});
    const current = {
      ...template,
      document: {
        ...template.document,
        policyId: await policyIdFromBody(template.document.body),
      },
    };
    const repository = memoryRepository({
      status: "present",
      version: current,
      discovery: "pending",
      publicationMarker: `pending:${current.document.policyId}`,
    });
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () =>
        ({
          query: vi.fn(() =>
            Promise.resolve({
              transport: "json",
              resolver: "primary",
              message: { Status: 3 },
            }),
          ),
        }) as unknown as Resolver,
    });

    await expect(
      service.confirmPublished(tenantId, domain, current.document.policyId, 1),
    ).rejects.toBeInstanceOf(MtaStsInitialDiscoveryMismatchError);
    expect(repository.confirmInitialPublished).not.toHaveBeenCalled();
  });

  it("follows a CNAME response with a separate TXT query", async () => {
    const template = existingVersion({});
    const current = {
      ...template,
      document: {
        ...template.document,
        policyId: await policyIdFromBody(template.document.body),
      },
    };
    const repository = memoryRepository({
      status: "present",
      version: current,
      discovery: "pending",
      publicationMarker: `pending:${current.document.policyId}`,
    });
    const target = "delegated.example.invalid";
    const query = vi.fn((name: string) =>
      Promise.resolve({
        transport: "json" as const,
        resolver: "primary" as const,
        message: {
          Status: 0,
          Answer:
            name === `_mta-sts.${domain}`
              ? [{ name: `${name}.`, type: 5, TTL: 300, data: `${target}.` }]
              : [
                  {
                    name: `${target}.`,
                    type: 16,
                    TTL: 300,
                    data: `"v=STSv1; id=${current.document.policyId}"`,
                  },
                ],
        },
      }),
    );
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () => ({ query }) as unknown as Resolver,
    });

    await expect(
      service.confirmPublished(tenantId, domain, current.document.policyId, 1),
    ).resolves.toMatchObject({ confirmed: true });
    expect(query.mock.calls.map(([name]) => name)).toEqual([`_mta-sts.${domain}`, target]);
  });

  it("uses the first syntactically valid id when the field is repeated", async () => {
    const template = existingVersion({});
    const current = {
      ...template,
      document: {
        ...template.document,
        policyId: await policyIdFromBody(template.document.body),
      },
    };
    const repository = memoryRepository({
      status: "present",
      version: current,
      discovery: "pending",
      publicationMarker: `pending:${current.document.policyId}`,
    });
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () =>
        resolverFor([
          {
            name: `_mta-sts.${domain}.`,
            type: 16,
            TTL: 300,
            data: `"v=STSv1; id=${current.document.policyId}; id=Ignored2"`,
          },
        ]),
    });

    await expect(
      service.confirmPublished(tenantId, domain, current.document.policyId, 1),
    ).resolves.toMatchObject({ confirmed: true });
  });

  it("accepts SP and HTAB around the first field delimiter", async () => {
    const template = existingVersion({});
    const current = {
      ...template,
      document: {
        ...template.document,
        policyId: await policyIdFromBody(template.document.body),
      },
    };
    const repository = memoryRepository({
      status: "present",
      version: current,
      discovery: "pending",
      publicationMarker: `pending:${current.document.policyId}`,
    });
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () =>
        resolverFor([
          {
            name: `_mta-sts.${domain}.`,
            type: 16,
            TTL: 300,
            data: `"v=STSv1 \t; \tid=${current.document.policyId}"`,
          },
        ]),
    });

    await expect(
      service.confirmPublished(tenantId, domain, current.document.policyId, 1),
    ).resolves.toMatchObject({ confirmed: true });
  });

  it.each([
    ["newline field whitespace", (id: string) => `"v=STSv1;\nid=${id}"`],
    ["control extension value", (id: string) => `"v=STSv1; id=${id}; future=\u0000"`],
    ["non-ASCII extension value", (id: string) => `"v=STSv1; id=${id}; future=é"`],
  ])("rejects %s in discovery syntax", async (_name, recordForId) => {
    const template = existingVersion({});
    const current = {
      ...template,
      document: {
        ...template.document,
        policyId: await policyIdFromBody(template.document.body),
      },
    };
    const repository = memoryRepository({
      status: "present",
      version: current,
      discovery: "pending",
      publicationMarker: `pending:${current.document.policyId}`,
    });
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () =>
        resolverFor([
          {
            name: `_mta-sts.${domain}.`,
            type: 16,
            TTL: 300,
            data: recordForId(current.document.policyId),
          },
        ]),
    });

    await expect(
      service.confirmPublished(tenantId, domain, current.document.policyId, 1),
    ).rejects.toBeInstanceOf(MtaStsInitialDiscoveryMismatchError);
    expect(repository.confirmInitialPublished).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "truncated answer",
      response: {
        transport: "json" as const,
        resolver: "primary" as const,
        message: {
          Status: 0,
          TC: true,
          Answer: [
            {
              name: `_mta-sts.${domain}.`,
              type: 16,
              TTL: 300,
              data: '"v=STSv1; id=0123456789abcdef"',
            },
          ],
        },
      },
    },
    {
      name: "unrelated answer owner",
      response: {
        transport: "json" as const,
        resolver: "primary" as const,
        message: {
          Status: 0,
          Answer: [
            {
              name: "unrelated.example.invalid.",
              type: 16,
              TTL: 300,
              data: '"v=STSv1; id=0123456789abcdef"',
            },
          ],
        },
      },
    },
  ])("rejects $name without confirming storage", async ({ response }) => {
    const template = existingVersion({});
    const current = {
      ...template,
      document: {
        ...template.document,
        policyId: await policyIdFromBody(template.document.body),
      },
    };
    const repository = memoryRepository({
      status: "present",
      version: current,
      discovery: "pending",
      publicationMarker: `pending:${current.document.policyId}`,
    });
    const responseWithCurrentId = {
      ...response,
      message: {
        ...response.message,
        Answer: response.message.Answer.map((record) => ({
          ...record,
          data: `"v=STSv1; id=${current.document.policyId}"`,
        })),
      },
    };
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () =>
        ({
          query: vi.fn(() => Promise.resolve(responseWithCurrentId)),
        }) as unknown as Resolver,
    });

    await expect(
      service.confirmPublished(tenantId, domain, current.document.policyId, 1),
    ).rejects.toThrow();
    expect(repository.confirmInitialPublished).not.toHaveBeenCalled();
  });

  it("derives a sorted complete MX set and creates one testing policy", async () => {
    const resolver = resolverFor([
      answer("example.invalid.", "20 mx-z.example.invalid."),
      answer("example.invalid.", "10 mx-a.example.invalid."),
      answer("example.invalid.", "20 mx-z.example.invalid."),
    ]);
    const repository = memoryRepository();
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () => resolver,
      now: () => new Date(createdAt),
    });

    const result = await service.prepare(tenantId, domain);

    expect(result.created).toBe(true);
    expect(result.view).toMatchObject({
      state: "prepared",
      domain,
      discovery: "pending",
      policy: {
        mode: "testing",
        mx: ["mx-a.example.invalid", "mx-z.example.invalid"],
        maxAge: 86400,
        createdAt,
        publishedAt: null,
      },
    });
    expect(result.view.policy?.body).toBe(
      "version: STSv1\r\nmode: testing\r\nmx: mx-a.example.invalid\r\nmx: mx-z.example.invalid\r\nmax_age: 86400\r\n",
    );
    expect(result.view.policy?.id).toMatch(/^[a-f0-9]{16}$/u);
    expect(resolver.query).toHaveBeenCalledWith(domain, "MX", {
      transport: "json",
    });
    expect(repository.createInitial).toHaveBeenCalledTimes(1);
  });

  it("returns an existing policy before creating a resolver or refreshing MX", async () => {
    const existing = existingVersion({
      policyId: "Existing1",
      mode: "enforce",
      mxPatterns: ["mx.example.invalid"],
      createdAt: "2026-09-01T00:00:00.000Z",
      publishedAt: "2026-09-02T00:00:00.000Z",
    });
    const repository = memoryRepository({
      status: "present",
      version: existing,
      discovery: "published",
      publicationMarker: "2026-09-14T12:30:00.000Z",
    });
    const createResolver = vi.fn(() => resolverFor([]));
    const now = vi.fn(() => new Date(createdAt));
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver,
      now,
    });

    const result = await service.prepare(tenantId, domain);

    expect(result.created).toBe(false);
    expect(result.view.policy).toMatchObject({
      id: "Existing1",
      mode: "enforce",
      createdAt: "2026-09-01T00:00:00.000Z",
      publishedAt: "2026-09-02T00:00:00.000Z",
    });
    expect(createResolver).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
    expect(repository.createInitial).not.toHaveBeenCalled();
  });

  it("preserves a concurrently created winner and its timestamp on retry", async () => {
    const winner = existingVersion({
      policyId: "Winner1",
      mode: "testing",
      mxPatterns: ["mx-winner.example.invalid"],
      createdAt: "2026-09-14T12:00:01.000Z",
      publishedAt: null,
    });
    const repository = memoryRepository({ status: "absent" });
    repository.createInitial.mockImplementationOnce(async () => {
      repository.state = {
        status: "present",
        version: winner,
        discovery: "pending",
        publicationMarker: `pending:${winner.document.policyId}`,
      };
      return "already-present";
    });
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () => resolverFor([answer(domain, "10 mx-loser.example.invalid")]),
      now: () => new Date(createdAt),
    });

    const result = await service.prepare(tenantId, domain);

    expect(result.created).toBe(false);
    expect(result.view.policy).toMatchObject({
      id: "Winner1",
      mx: ["mx-winner.example.invalid"],
      createdAt: winner.createdAt,
    });
  });

  it("fails inactive and cross-tenant requests before DNS or writes", async () => {
    const inactiveRepository = memoryRepository();
    const inactiveResolver = resolverFor([answer(domain, "10 mx.example.invalid")]);
    const inactive = createMtaStsInitialPreparationService({
      repository: inactiveRepository,
      domains: domainStore(0),
      createResolver: () => inactiveResolver,
    });
    await expect(inactive.prepare(tenantId, domain)).rejects.toBeInstanceOf(
      MtaStsInitialInactiveDomainError,
    );
    expect(inactiveRepository.inspectInitial).not.toHaveBeenCalled();
    expect(inactiveResolver.query).not.toHaveBeenCalled();
    expect(inactiveRepository.createInitial).not.toHaveBeenCalled();

    const crossTenantRepository = memoryRepository();
    const crossTenantResolver = resolverFor([answer(domain, "10 mx.example.invalid")]);
    const crossTenant = createMtaStsInitialPreparationService({
      repository: crossTenantRepository,
      domains: domainStore(1, "tenant-b"),
      createResolver: () => crossTenantResolver,
    });
    await expect(crossTenant.prepare(tenantId, domain)).rejects.toBeInstanceOf(
      MtaStsInitialDomainNotFoundError,
    );
    expect(crossTenantResolver.query).not.toHaveBeenCalled();
    expect(crossTenantRepository.inspectInitial).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "null answer set",
      response: {
        transport: "json" as const,
        resolver: "primary" as const,
        message: { Status: 0, Answer: null },
      },
    },
    {
      name: "mixed malformed MX answers",
      response: {
        transport: "json" as const,
        resolver: "primary" as const,
        message: {
          Status: 0,
          Answer: [answer(domain, "10 mx.example.invalid"), answer(domain, "not-an-mx")],
        },
      },
    },
    {
      name: "null answer item",
      response: {
        transport: "json" as const,
        resolver: "primary" as const,
        message: {
          Status: 0,
          Answer: [null, answer(domain, "10 mx.example.invalid")],
        },
      },
    },
  ])("rejects $name without persisting a partial policy", async ({ response }) => {
    const repository = memoryRepository();
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () =>
        ({
          query: vi.fn(() => Promise.resolve(response)),
        }) as unknown as Resolver,
    });

    await expect(service.prepare(tenantId, domain)).rejects.toBeInstanceOf(
      MtaStsInitialMxValidationError,
    );
    expect(repository.createInitial).not.toHaveBeenCalled();
  });

  it("distinguishes unavailable MX from a definitive invalid response", async () => {
    const unavailable = createMtaStsInitialPreparationService({
      repository: memoryRepository(),
      domains: domainStore(),
      createResolver: () => resolverWithStatus(2),
    });
    await expect(unavailable.prepare(tenantId, domain)).rejects.toBeInstanceOf(
      MtaStsInitialMxUnavailableError,
    );

    const invalid = createMtaStsInitialPreparationService({
      repository: memoryRepository(),
      domains: domainStore(),
      createResolver: () => resolverWithStatus(3),
    });
    await expect(invalid.prepare(tenantId, domain)).rejects.toBeInstanceOf(
      MtaStsInitialMxValidationError,
    );

    const truncated = createMtaStsInitialPreparationService({
      repository: memoryRepository(),
      domains: domainStore(),
      createResolver: () =>
        ({
          query: vi.fn(() =>
            Promise.resolve({
              transport: "json" as const,
              resolver: "primary" as const,
              message: {
                Status: 0,
                TC: true,
                Answer: [answer(domain, "10 mx.example.invalid")],
              },
            }),
          ),
        }) as unknown as Resolver,
    });
    await expect(truncated.prepare(tenantId, domain)).rejects.toBeInstanceOf(
      MtaStsInitialMxUnavailableError,
    );
  });

  it("fails closed on an inconsistent retained policy state", async () => {
    const repository = memoryRepository({
      status: "corrupt",
      reason: "history",
    });
    const resolver = resolverFor([answer(domain, "10 mx.example.invalid")]);
    const service = createMtaStsInitialPreparationService({
      repository,
      domains: domainStore(),
      createResolver: () => resolver,
    });

    await expect(service.prepare(tenantId, domain)).rejects.toBeInstanceOf(
      MtaStsInitialConsistencyError,
    );
    expect(resolver.query).not.toHaveBeenCalled();
    expect(repository.createInitial).not.toHaveBeenCalled();
  });
});

function domainStore(isActive: 0 | 1 = 1, rowTenant = tenantId) {
  return {
    find: vi.fn(() => Promise.resolve(monitoredDomain(isActive, rowTenant))),
  };
}

function monitoredDomain(isActive: 0 | 1, rowTenant: string): MonitoredDomainRow {
  return {
    tenant_id: rowTenant,
    domain,
    added_at: "2026-09-01T00:00:00.000Z",
    ingest_mode: "central",
    report_token: "synthetic-token",
    is_active: isActive,
  };
}

function memoryRepository(initial: MtaStsInitialRepositoryState = { status: "absent" }) {
  const repository = {
    state: initial,
    inspectInitial: vi.fn(async () => repository.state),
    createInitial: vi.fn(async (version: Omit<MtaStsPolicyVersion, "revision">) => {
      if (repository.state.status !== "absent") return "already-present" as const;
      repository.state = {
        status: "present",
        version: { ...version, revision: 1 },
        discovery: "pending",
        publicationMarker: `pending:${version.document.policyId}`,
      };
      return "created" as const;
    }),
    refreshInitial: vi.fn(
      async (expected: unknown, version: Omit<MtaStsPolicyVersion, "revision">) => {
        if (repository.state.status !== "present" || !matchesCurrent(expected, repository.state)) {
          return "conflict" as const;
        }
        repository.state = {
          status: "present",
          version: {
            ...version,
            revision: (repository.state.version.revision ?? 0) + 1,
          },
          discovery: "pending",
          publicationMarker: `pending:${version.document.policyId}`,
        };
        return "refreshed" as const;
      },
    ),
    confirmInitialPublished: vi.fn(async (_expected: unknown, publishedAt: string) => {
      if (repository.state.status !== "present") return "conflict" as const;
      repository.state = {
        ...repository.state,
        version: { ...repository.state.version, publishedAt },
        discovery: "published",
        publicationMarker: publishedAt,
      };
      return "confirmed" as const;
    }),
  };
  return repository;
}

function matchesCurrent(
  expected: unknown,
  current: Extract<MtaStsInitialRepositoryState, { status: "present" }>,
) {
  if (typeof expected !== "object" || expected === null || !("version" in expected)) return false;
  const version = (
    expected as { version?: { revision?: unknown; document?: { policyId?: unknown } } }
  ).version;
  return (
    version?.revision === current.version.revision &&
    version.document?.policyId === current.version.document.policyId
  );
}

async function currentTestingVersion(mxPatterns?: readonly string[]): Promise<MtaStsPolicyVersion> {
  const version = existingVersion(mxPatterns === undefined ? {} : { mxPatterns });
  return {
    ...version,
    document: { ...version.document, policyId: await policyIdFromBody(version.document.body) },
  };
}

function publishedState(version: MtaStsPolicyVersion): MtaStsInitialRepositoryState {
  return {
    status: "present",
    version,
    discovery: "published",
    publicationMarker: version.publishedAt ?? "2026-09-14T12:30:00.000Z",
  };
}

function existingVersion(
  overrides: Partial<Pick<MtaStsPolicyVersion, "createdAt" | "publishedAt">> &
    Partial<Pick<MtaStsPolicyVersion["document"], "policyId" | "mode" | "mxPatterns">>,
): MtaStsPolicyVersion {
  const policy = {
    domain,
    policyId: overrides.policyId ?? "Existing1",
    mode: overrides.mode ?? ("testing" as const),
    mxPatterns: overrides.mxPatterns ?? ["mx.example.invalid"],
    maxAge: 86400,
  };
  const body = [
    "version: STSv1",
    `mode: ${policy.mode}`,
    ...policy.mxPatterns.map((host) => `mx: ${host}`),
    `max_age: ${String(policy.maxAge)}`,
    "",
  ].join("\r\n");
  return {
    revision: 1,
    tenantId,
    document: { ...policy, body },
    createdAt: overrides.createdAt ?? createdAt,
    publishedAt: overrides.publishedAt ?? null,
  };
}

function resolverFor(answers: readonly unknown[]): Resolver {
  return {
    query: vi.fn(() =>
      Promise.resolve({
        transport: "json" as const,
        resolver: "primary" as const,
        message: { Status: 0, Answer: answers },
      }),
    ),
  } as unknown as Resolver;
}

function resolverWithStatus(status: number): Resolver {
  return {
    query: vi.fn(() =>
      Promise.resolve({
        transport: "json" as const,
        resolver: "primary" as const,
        message: { Status: status },
      }),
    ),
  };
}

function answer(name: string, data: string) {
  return { name, type: 15, TTL: 300, data };
}
