import { describe, expect, it } from "vitest";

import {
  createMtaStsPublicationService as createRawMtaStsPublicationService,
  type MtaStsPublicationCoordinatorNamespace,
  type MtaStsPublicationOptions,
  type MtaStsDnsWriter,
  type MtaStsPolicyCandidate,
  type MtaStsPolicyRepository,
  type MtaStsPolicyVersion,
} from "../../src/mta-sts/publication";
import type { MtaStsPolicyDocument } from "../../src/shared/types";

function createMtaStsPublicationService(
  repository: MtaStsPolicyRepository,
  dnsWriter: MtaStsDnsWriter,
  options: Omit<MtaStsPublicationOptions, "coordinator"> = {},
  coordinator: MtaStsPublicationCoordinatorNamespace = new MemoryCoordinatorNamespace(),
) {
  return createRawMtaStsPublicationService(repository, dnsWriter, {
    ...options,
    coordinator,
  });
}

describe("MTA-STS publication", () => {
  it("persists the served body before publishing its TXT id", async () => {
    const events: string[] = [];
    const repository = memoryRepository(events);
    const dnsWriter: MtaStsDnsWriter = {
      publishPolicyId(domain, policyId) {
        expect(events).toEqual(["store:Version2"]);
        events.push(`dns:${domain}:${policyId}`);
        return Promise.resolve();
      },
      removePolicyId: () => Promise.resolve(),
    };
    const service = createMtaStsPublicationService(repository, dnsWriter, {
      now: () => new Date("2026-08-20T00:00:00.000Z"),
      nextPolicyId: () => "Version3",
    });

    const result = await service.publish("tenant-a", policy());

    expect(result).toEqual({ status: "published" });
    expect(events).toEqual([
      "store:Version2",
      "dns:example.invalid:Version2",
      "published:Version2",
    ]);
  });

  it("leaves the body served and retries the same pending id after DNS failure", async () => {
    const events: string[] = [];
    let attempts = 0;
    const service = createMtaStsPublicationService(
      memoryRepository(events),
      {
        publishPolicyId(_domain, policyId) {
          events.push(`dns:${policyId}`);
          attempts += 1;
          if (attempts === 1) {
            return Promise.reject(new Error("synthetic DNS failure"));
          }
          return Promise.resolve();
        },
        removePolicyId: () => Promise.resolve(),
      },
      { now: () => new Date("2026-08-20T00:00:00.000Z") },
    );

    await expect(service.publish("tenant-a", policy())).resolves.toEqual({
      status: "pending",
    });
    await expect(service.retry("tenant-a", "example.invalid", "Version2")).resolves.toEqual({
      status: "published",
    });

    expect(events).toEqual([
      "store:Version2",
      "dns:Version2",
      "dns:Version2",
      "published:Version2",
    ]);
  });

  it("rejects a retry for a pending version that is no longer the served projection", async () => {
    const dnsWriter: MtaStsDnsWriter = {
      publishPolicyId: () => Promise.reject(new Error("must not publish")),
      removePolicyId: () => Promise.resolve(),
    };
    const pending = {
      revision: 1,
      tenantId: "tenant-a",
      document: policy(),
      createdAt: "2026-08-20T00:00:00.000Z",
      publishedAt: null,
    };
    const repository: MtaStsPolicyRepository = {
      writeCandidate: () => Promise.resolve(false),
      findVersion: () => Promise.resolve(pending),
      findCurrent: () =>
        Promise.resolve({
          ...pending,
          document: { ...pending.document, policyId: "Version3" },
        }),
      markPublished: () => Promise.resolve(false),
      claimRemoval: () => Promise.resolve(false),
      deleteCurrent: () => Promise.resolve(false),
    };
    const service = createMtaStsPublicationService(repository, dnsWriter);

    await expect(service.retry("tenant-a", "example.invalid", "Version2")).rejects.toThrow(
      "no longer the current served policy",
    );
  });

  it("rejects a retry for a published history revision that is no longer current", async () => {
    const historical: MtaStsPolicyVersion = {
      revision: 1,
      tenantId: "tenant-a",
      document: policy(),
      createdAt: "2026-08-20T00:00:00.000Z",
      publishedAt: "2026-08-20T00:01:00.000Z",
    };
    const repository: MtaStsPolicyRepository = {
      writeCandidate: () => Promise.resolve(false),
      findVersion: () => Promise.resolve(historical),
      findCurrent: () =>
        Promise.resolve({
          ...historical,
          revision: 2,
          document: policy("Version3"),
        }),
      markPublished: () => Promise.resolve(false),
      claimRemoval: () => Promise.resolve(false),
      deleteCurrent: () => Promise.resolve(false),
    };
    const service = createMtaStsPublicationService(repository, {
      publishPolicyId: () => Promise.reject(new Error("must not publish")),
      removePolicyId: () => Promise.resolve(),
    });

    await expect(service.retry("tenant-a", "example.invalid", "Version2")).rejects.toThrow(
      "no longer the current served policy",
    );
  });

  it("rejects malformed domains, modes, and MX patterns before writing or publishing", async () => {
    const events: string[] = [];
    const service = createMtaStsPublicationService(
      memoryRepository(events),
      successfulDnsWriter(events),
    );
    const invalidMx = {
      ...policy(),
      mxPatterns: ["mx..example.invalid"],
      body: "version: STSv1\r\nmode: enforce\r\nmx: mx..example.invalid\r\nmax_age: 86400\r\n",
    };
    const invalidDomain = { ...policy(), domain: "example..invalid" };
    const invalidMode = {
      ...policy(),
      mode: "unexpected" as "enforce",
      body: "version: STSv1\r\nmode: unexpected\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n",
    };

    await expect(service.publish("tenant-a", invalidMx)).rejects.toThrow("invalid");
    await expect(service.publish("tenant-a", invalidDomain)).rejects.toThrow("invalid");
    await expect(service.publish("tenant-a", invalidMode)).rejects.toThrow("invalid");
    expect(events).toEqual([]);
  });

  it("serializes overlapping publications for one tenant and domain", async () => {
    const events: string[] = [];
    let releaseFirstDns: (() => void) | undefined;
    const firstDns = new Promise<void>((resolve) => {
      releaseFirstDns = resolve;
    });
    const service = createMtaStsPublicationService(memoryRepository(events), {
      publishPolicyId(_domain, policyId) {
        events.push(`dns:${policyId}`);
        return policyId === "Version2" ? firstDns : Promise.resolve();
      },
      removePolicyId: () => Promise.resolve(),
    });

    const first = service.publish("tenant-a", policy());
    await flush();
    const second = service.publish("tenant-a", policy("Version3"));
    await flush();

    expect(events).toEqual(["store:Version2", "dns:Version2"]);
    releaseFirstDns?.();
    await Promise.all([first, second]);
    expect(events).toEqual([
      "store:Version2",
      "dns:Version2",
      "published:Version2",
      "store:Version3",
      "dns:Version3",
      "published:Version3",
    ]);
  });

  it("serializes the opposite cross-instance ordering when the later revision acquires first", async () => {
    const events: string[] = [];
    const coordinator = new MemoryCoordinatorNamespace();
    let releaseLaterDns: (() => void) | undefined;
    const laterDns = new Promise<void>((resolve) => {
      releaseLaterDns = resolve;
    });
    const repository = memoryRepository(events);
    const dnsWriter: MtaStsDnsWriter = {
      publishPolicyId(_domain, policyId) {
        events.push(`dns:${policyId}`);
        return policyId === "Version3" ? laterDns : Promise.resolve();
      },
      removePolicyId: () => Promise.resolve(),
    };
    const firstService = createMtaStsPublicationService(repository, dnsWriter, {}, coordinator);
    const secondService = createMtaStsPublicationService(repository, dnsWriter, {}, coordinator);

    const later = secondService.publish("tenant-a", policy("Version3"));
    await flush();
    const earlier = firstService.publish("tenant-a", policy());
    await flush();

    expect(events).toEqual(["store:Version3", "dns:Version3"]);
    releaseLaterDns?.();
    await expect(later).resolves.toEqual({ status: "published" });
    await expect(earlier).resolves.toEqual({ status: "published" });
    expect(events).toEqual([
      "store:Version3",
      "dns:Version3",
      "published:Version3",
      "store:Version2",
      "dns:Version2",
      "published:Version2",
    ]);
  });

  it("repairs discovery to the CAS winner when confirmation loses", async () => {
    const events: string[] = [];
    const earlier: MtaStsPolicyVersion = {
      revision: 1,
      tenantId: "tenant-a",
      document: policy("Version2"),
      createdAt: "2026-08-20T00:00:00.000Z",
      publishedAt: null,
    };
    const later: MtaStsPolicyVersion = {
      revision: 2,
      tenantId: "tenant-a",
      document: policy("Version3"),
      createdAt: "2026-08-20T00:01:00.000Z",
      publishedAt: "2026-08-20T00:02:00.000Z",
    };
    let current: MtaStsPolicyVersion | null = null;
    let currentReads = 0;
    const repository: MtaStsPolicyRepository = {
      writeCandidate(version) {
        current = { ...version, revision: earlier.revision };
        return Promise.resolve(true);
      },
      findVersion: () => Promise.resolve(current),
      findCurrent: () => {
        currentReads += 1;
        if (currentReads === 2) current = later;
        return Promise.resolve(current);
      },
      markPublished: () => Promise.resolve(false),
      claimRemoval: () => Promise.resolve(false),
      deleteCurrent: () => Promise.resolve(false),
    };
    const service = createMtaStsPublicationService(repository, {
      publishPolicyId(_domain, policyId) {
        events.push(`dns:${policyId}`);
        return Promise.resolve();
      },
      removePolicyId: () => Promise.resolve(),
    });

    await expect(service.publish("tenant-a", policy("Version2"))).rejects.toThrow(
      "lost its durable coordination claim",
    );
    expect(events).toEqual(["dns:Version2", "dns:Version3"]);
  });

  it("serializes a delayed earlier DNS write before a later cross-instance publication", async () => {
    const events: string[] = [];
    const repository = durableRepository(events);
    const coordinator = new MemoryCoordinatorNamespace();
    let releaseDns: (() => void) | undefined;
    const firstDns = new Promise<void>((resolve) => {
      releaseDns = resolve;
    });
    const dnsWriter: MtaStsDnsWriter = {
      publishPolicyId(_domain, policyId) {
        events.push(`dns:${policyId}`);
        return policyId === "Version2" ? firstDns : Promise.resolve();
      },
      removePolicyId: () => Promise.resolve(),
    };
    const firstService = createMtaStsPublicationService(repository, dnsWriter, {}, coordinator);
    const secondService = createMtaStsPublicationService(repository, dnsWriter, {}, coordinator);

    const first = firstService.publish("tenant-a", policy());
    await flush();
    const second = secondService.publish("tenant-a", policy("Version3"));
    await flush();
    expect(events).toEqual(["store:Version2", "dns:Version2"]);
    releaseDns?.();
    await expect(first).resolves.toEqual({ status: "published" });
    await expect(second).resolves.toEqual({ status: "published" });
    expect(events).toEqual([
      "store:Version2",
      "dns:Version2",
      "published:Version2",
      "store:Version3",
      "dns:Version3",
      "published:Version3",
    ]);
  });

  it("allows another service to retry only the shared pending projection", async () => {
    const events: string[] = [];
    const repository = durableRepository(events);
    let attempts = 0;
    const dnsWriter: MtaStsDnsWriter = {
      publishPolicyId(_domain, policyId) {
        events.push(`dns:${policyId}`);
        attempts += 1;
        return attempts === 1
          ? Promise.reject(new Error("synthetic DNS failure"))
          : Promise.resolve();
      },
      removePolicyId: () => Promise.resolve(),
    };
    const coordinator = new MemoryCoordinatorNamespace();
    const firstService = createMtaStsPublicationService(repository, dnsWriter, {}, coordinator);
    const secondService = createMtaStsPublicationService(repository, dnsWriter, {}, coordinator);

    await expect(firstService.publish("tenant-a", policy())).resolves.toEqual({
      status: "pending",
    });
    await expect(secondService.publish("tenant-a", policy("Version3"))).rejects.toThrow(
      "already pending",
    );
    await expect(secondService.retry("tenant-a", "example.invalid", "Version2")).resolves.toEqual({
      status: "published",
    });
    expect(events).toEqual([
      "store:Version2",
      "dns:Version2",
      "dns:Version2",
      "published:Version2",
    ]);
  });

  it("restores a previous body under its content-derived policy id", async () => {
    const events: string[] = [];
    const service = createMtaStsPublicationService(
      memoryRepository(events),
      successfulDnsWriter(events),
      {
        now: () => new Date("2026-08-20T00:00:00.000Z"),
        nextPolicyId: () => "Rollback3",
      },
    );

    await service.publish("tenant-a", policy());
    await expect(service.rollback("tenant-a", "example.invalid", "Version2")).resolves.toEqual({
      status: "published",
    });

    expect(events).toEqual([
      "store:Version2",
      "dns:example.invalid:Version2",
      "published:Version2",
      "store:d2b422b1cfe8db6a",
      "dns:example.invalid:d2b422b1cfe8db6a",
      "published:d2b422b1cfe8db6a",
    ]);
  });

  it("publishes mode none before removing the current projection after max_age", async () => {
    const events: string[] = [];
    let currentTime = new Date("2026-08-20T00:00:00.000Z");
    const service = createMtaStsPublicationService(
      memoryRepository(events),
      {
        publishPolicyId(domain, policyId) {
          events.push(`dns:${domain}:${policyId}`);
          return Promise.resolve();
        },
        removePolicyId(domain) {
          events.push(`remove:${domain}`);
          return Promise.resolve();
        },
      },
      {
        now: () => currentTime,
        nextPolicyId: () => "Removal3",
      },
    );

    await service.publish("tenant-a", policy("Version2", 2));
    await service.beginRemoval("tenant-a", "example.invalid", 2);
    await expect(service.finalizeRemoval("tenant-a", "example.invalid")).resolves.toEqual({
      status: "not-ready",
    });
    currentTime = new Date("2026-08-20T00:00:02.000Z");
    await expect(service.finalizeRemoval("tenant-a", "example.invalid")).resolves.toEqual({
      status: "removed",
    });

    expect(events).toEqual([
      "store:Version2",
      "dns:example.invalid:Version2",
      "published:Version2",
      "store:033ea97c911d30dd",
      "dns:example.invalid:033ea97c911d30dd",
      "published:033ea97c911d30dd",
      "remove:example.invalid",
      "deleted:033ea97c911d30dd",
    ]);
  });

  it("does not shorten the previous policy max_age when beginning removal", async () => {
    const candidates: MtaStsPolicyCandidate[] = [];
    const current: MtaStsPolicyVersion = {
      revision: 1,
      tenantId: "tenant-a",
      document: policy(),
      createdAt: "2026-08-20T00:00:00.000Z",
      publishedAt: "2026-08-20T00:00:00.000Z",
    };
    const repository: MtaStsPolicyRepository = {
      writeCandidate(version) {
        candidates.push(version);
        current.revision = 2;
        current.document = version.document;
        current.createdAt = version.createdAt;
        current.publishedAt = version.publishedAt;
        return Promise.resolve(true);
      },
      findVersion: () => Promise.resolve(null),
      findCurrent: () => Promise.resolve(current),
      markPublished: () => Promise.resolve(true),
      claimRemoval: () => Promise.resolve(false),
      deleteCurrent: () => Promise.resolve(false),
    };
    const service = createMtaStsPublicationService(
      repository,
      {
        publishPolicyId: () => Promise.resolve(),
        removePolicyId: () => Promise.resolve(),
      },
      {
        now: () => new Date("2026-08-20T00:00:00.000Z"),
        nextPolicyId: () => "Removal3",
      },
    );

    await service.beginRemoval("tenant-a", "example.invalid", 2);

    expect(candidates[0]?.document.maxAge).toBe(86400);
  });

  it("serializes final removal ahead of a replacement publication", async () => {
    const events: string[] = [];
    let releaseRemoval: (() => void) | undefined;
    const removalStarted = new Promise<void>((resolve) => {
      releaseRemoval = resolve;
    });
    const service = createMtaStsPublicationService(
      memoryRepository(events),
      {
        publishPolicyId(domain, policyId) {
          events.push(`dns:${domain}:${policyId}`);
          return Promise.resolve();
        },
        removePolicyId(domain) {
          events.push(`remove:${domain}`);
          return removalStarted;
        },
      },
      {
        now: () => new Date("2026-08-20T00:00:00.000Z"),
        nextPolicyId: () => "Removal3",
      },
    );

    await service.beginRemoval("tenant-a", "example.invalid", 0);
    const finalization = service.finalizeRemoval("tenant-a", "example.invalid");
    await flush();
    const replacement = service.publish("tenant-a", policy("Version4"));
    await flush();

    expect(events).toEqual([
      "store:f34d9a1404c7b502",
      "dns:example.invalid:f34d9a1404c7b502",
      "published:f34d9a1404c7b502",
      "remove:example.invalid",
    ]);
    releaseRemoval?.();
    await expect(finalization).resolves.toEqual({ status: "removed" });
    await expect(replacement).resolves.toEqual({ status: "published" });
    expect(events).toEqual([
      "store:f34d9a1404c7b502",
      "dns:example.invalid:f34d9a1404c7b502",
      "published:f34d9a1404c7b502",
      "remove:example.invalid",
      "deleted:f34d9a1404c7b502",
      "store:Version4",
      "dns:example.invalid:Version4",
      "published:Version4",
    ]);
  });

  it("blocks a second service instance until a claimed removal deletes the projection", async () => {
    const events: string[] = [];
    const repository = durableRepository(events);
    let releaseRemoval: (() => void) | undefined;
    const pendingRemoval = new Promise<void>((resolve) => {
      releaseRemoval = resolve;
    });
    const dnsWriter: MtaStsDnsWriter = {
      publishPolicyId(domain, policyId) {
        events.push(`dns:${domain}:${policyId}`);
        return Promise.resolve();
      },
      removePolicyId(domain) {
        events.push(`remove:${domain}`);
        return pendingRemoval;
      },
    };
    const firstService = createMtaStsPublicationService(repository, dnsWriter, {
      now: () => new Date("2026-08-20T00:00:00.000Z"),
      nextPolicyId: () => "Removal3",
    });
    const secondService = createMtaStsPublicationService(repository, dnsWriter);

    await firstService.beginRemoval("tenant-a", "example.invalid", 0);
    const finalization = firstService.finalizeRemoval("tenant-a", "example.invalid");
    await flush();
    await expect(secondService.publish("tenant-a", policy("Version4"))).rejects.toThrow(
      "already pending",
    );
    releaseRemoval?.();
    await expect(finalization).resolves.toEqual({ status: "removed" });
    await expect(secondService.publish("tenant-a", policy("Version4"))).resolves.toEqual({
      status: "published",
    });
    expect(events).toEqual([
      "store:f34d9a1404c7b502",
      "dns:example.invalid:f34d9a1404c7b502",
      "published:f34d9a1404c7b502",
      "claim:f34d9a1404c7b502",
      "remove:example.invalid",
      "deleted:f34d9a1404c7b502",
      "store:Version4",
      "dns:example.invalid:Version4",
      "published:Version4",
    ]);
  });

  it("treats a duplicate finalizer as removed after the other finalizer deleted it", async () => {
    const events: string[] = [];
    const repository = durableRepository(events);
    let removeCalls = 0;
    let releaseFirstRemoval: (() => void) | undefined;
    const firstRemoval = new Promise<void>((resolve) => {
      releaseFirstRemoval = resolve;
    });
    const dnsWriter: MtaStsDnsWriter = {
      publishPolicyId(domain, policyId) {
        events.push(`dns:${domain}:${policyId}`);
        return Promise.resolve();
      },
      removePolicyId(domain) {
        removeCalls += 1;
        events.push(`remove:${domain}:${String(removeCalls)}`);
        return removeCalls === 1 ? firstRemoval : Promise.resolve();
      },
    };
    const options = {
      now: () => new Date("2026-08-20T00:00:00.000Z"),
      nextPolicyId: () => "Removal3",
    };
    const firstService = createMtaStsPublicationService(repository, dnsWriter, options);
    const secondService = createMtaStsPublicationService(repository, dnsWriter, options);

    await firstService.beginRemoval("tenant-a", "example.invalid", 0);
    const firstFinalizer = firstService.finalizeRemoval("tenant-a", "example.invalid");
    await flush();
    await expect(secondService.finalizeRemoval("tenant-a", "example.invalid")).resolves.toEqual({
      status: "removed",
    });
    releaseFirstRemoval?.();
    await expect(firstFinalizer).resolves.toEqual({ status: "removed" });
    expect(events).toEqual([
      "store:f34d9a1404c7b502",
      "dns:example.invalid:f34d9a1404c7b502",
      "published:f34d9a1404c7b502",
      "claim:f34d9a1404c7b502",
      "remove:example.invalid:1",
      "claim:f34d9a1404c7b502",
      "remove:example.invalid:2",
      "deleted:f34d9a1404c7b502",
    ]);
  });

  it("does not report removal when a conditional delete lost to a current projection", async () => {
    const removed = {
      revision: 1,
      tenantId: "tenant-a",
      document: nonePolicy(),
      createdAt: "2026-08-20T00:00:00.000Z",
      publishedAt: "2026-08-20T00:00:00.000Z",
    };
    let reads = 0;
    const repository: MtaStsPolicyRepository = {
      writeCandidate: () => Promise.resolve(false),
      findVersion: () => Promise.resolve(null),
      findCurrent: () => {
        reads += 1;
        return Promise.resolve(
          reads === 1
            ? removed
            : {
                ...removed,
                document: policy("Version4"),
              },
        );
      },
      markPublished: () => Promise.resolve(false),
      claimRemoval: () => Promise.resolve(true),
      deleteCurrent: () => Promise.resolve(false),
    };
    const service = createMtaStsPublicationService(repository, {
      publishPolicyId: () => Promise.resolve(),
      removePolicyId: () => Promise.resolve(),
    });

    await expect(service.finalizeRemoval("tenant-a", "example.invalid")).resolves.toEqual({
      status: "not-ready",
    });
  });
});

function policy(policyId = "Version2", maxAge = 86400): MtaStsPolicyDocument {
  return {
    domain: "example.invalid",
    policyId,
    mode: "enforce",
    mxPatterns: ["mx.example.invalid"],
    maxAge,
    body: `version: STSv1\r\nmode: enforce\r\nmx: mx.example.invalid\r\nmax_age: ${String(maxAge)}\r\n`,
  };
}

function nonePolicy(policyId = "Removal3"): MtaStsPolicyDocument {
  return {
    domain: "example.invalid",
    policyId,
    mode: "none",
    mxPatterns: [],
    maxAge: 0,
    body: "version: STSv1\r\nmode: none\r\nmax_age: 0\r\n",
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function memoryRepository(events: string[]): MtaStsPolicyRepository {
  const versions = new Map<string, MtaStsPolicyVersion>();
  let current: MtaStsPolicyVersion | null = null;
  let nextRevision = 1;
  return {
    writeCandidate(version) {
      if (current?.publishedAt === null) {
        return Promise.resolve(false);
      }
      const persisted = { ...version, revision: nextRevision++ };
      versions.set(persisted.document.policyId, persisted);
      current = persisted;
      events.push(`store:${persisted.document.policyId}`);
      return Promise.resolve(true);
    },
    findVersion(_tenantId, _domain, policyId) {
      return Promise.resolve(versions.get(policyId) ?? null);
    },
    findCurrent() {
      return Promise.resolve(current);
    },
    markPublished(_tenantId, _domain, policyId, revision, publishedAt) {
      const version = versions.get(policyId);
      if (
        version === undefined ||
        current?.document.policyId !== policyId ||
        current.revision !== revision
      ) {
        return Promise.resolve(false);
      }
      const published = { ...version, publishedAt };
      versions.set(policyId, published);
      current = published;
      events.push(`published:${policyId}`);
      return Promise.resolve(true);
    },
    claimRemoval(_tenantId, _domain, policyId, revision) {
      return Promise.resolve(
        current?.document.policyId === policyId &&
          current.revision === revision &&
          current.publishedAt !== null,
      );
    },
    deleteCurrent(_tenantId, _domain, policyId, revision) {
      if (current?.document.policyId !== policyId || current.revision !== revision) {
        return Promise.resolve(false);
      }
      current = null;
      events.push(`deleted:${policyId}`);
      return Promise.resolve(true);
    },
  };
}

function successfulDnsWriter(events: string[]): MtaStsDnsWriter {
  return {
    publishPolicyId(domain, policyId) {
      events.push(`dns:${domain}:${policyId}`);
      return Promise.resolve();
    },
    removePolicyId: () => Promise.resolve(),
  };
}

function durableRepository(events: string[]): MtaStsPolicyRepository {
  const versions = new Map<string, MtaStsPolicyVersion>();
  let current: MtaStsPolicyVersion | null = null;
  let nextRevision = 1;
  let state: "ready" | "pending" | "removing" = "ready";
  return {
    writeCandidate(version) {
      if (state !== "ready") {
        return Promise.resolve(false);
      }
      const persisted = { ...version, revision: nextRevision++ };
      versions.set(persisted.document.policyId, persisted);
      current = persisted;
      state = "pending";
      events.push(`store:${persisted.document.policyId}`);
      return Promise.resolve(true);
    },
    findVersion(_tenantId, _domain, policyId) {
      return Promise.resolve(versions.get(policyId) ?? null);
    },
    findCurrent() {
      return Promise.resolve(current);
    },
    markPublished(_tenantId, _domain, policyId, revision, publishedAt) {
      if (
        current?.document.policyId !== policyId ||
        current.revision !== revision ||
        state !== "pending"
      ) {
        return Promise.resolve(false);
      }
      current = { ...current, publishedAt };
      versions.set(policyId, current);
      state = "ready";
      events.push(`published:${policyId}`);
      return Promise.resolve(true);
    },
    claimRemoval(_tenantId, _domain, policyId, revision) {
      if (
        current?.document.policyId !== policyId ||
        current.revision !== revision ||
        current.publishedAt === null ||
        (state !== "ready" && state !== "removing")
      ) {
        return Promise.resolve(false);
      }
      if (state === "ready") {
        state = "removing";
      }
      events.push(`claim:${policyId}`);
      return Promise.resolve(true);
    },
    deleteCurrent(_tenantId, _domain, policyId, revision) {
      if (
        current?.document.policyId !== policyId ||
        current.revision !== revision ||
        state !== "removing"
      ) {
        return Promise.resolve(false);
      }
      current = null;
      state = "ready";
      events.push(`deleted:${policyId}`);
      return Promise.resolve(true);
    },
  };
}

class MemoryCoordinatorNamespace implements MtaStsPublicationCoordinatorNamespace {
  private readonly locks = new Map<string, { leaseId: string; expiresAt: number }>();
  private sequence = 0;

  getByName(name: string) {
    return {
      acquireDomainLock: async (leaseMs: number) => {
        const current = this.locks.get(name);
        const now = Date.now();
        if (current !== undefined && current.expiresAt > now) {
          return { acquired: false, leaseId: null, expiresAt: current.expiresAt };
        }
        const leaseId = `lease-${String(++this.sequence)}`;
        const expiresAt = now + leaseMs;
        this.locks.set(name, { leaseId, expiresAt });
        return { acquired: true, leaseId, expiresAt };
      },
      renewDomainLock: async (leaseId: string, leaseMs: number) => {
        const current = this.locks.get(name);
        if (current?.leaseId !== leaseId || current.expiresAt <= Date.now()) return false;
        current.expiresAt = Date.now() + leaseMs;
        return true;
      },
      releaseDomainLock: async (leaseId: string) => {
        const current = this.locks.get(name);
        if (current?.leaseId !== leaseId) return false;
        this.locks.delete(name);
        return true;
      },
    };
  }
}
