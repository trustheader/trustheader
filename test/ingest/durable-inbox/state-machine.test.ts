import { describe, expect, it, vi } from "vitest";

import {
  createDurableInboxStateMachine,
  createInMemoryDurableInboxStore,
  DURABLE_INBOX_SHED_METRIC,
  type DurableInboxAuthority,
  type DurableInboxDirectoryAdapter,
  type DurableInboxStateStore,
  PRE_ADMISSION_LIFECYCLE_MS,
} from "../../../src/ingest/durable-inbox/state-machine";

const limits = {
  byteCapacity: 100,
  objectCapacity: 20,
  activeIdentityCapacity: 4,
  claimLeaseMs: 10,
  authorityRetry: { maxAttempts: 2, baseDelayMs: 5, maxDelayMs: 10 },
  publicationRetry: { maxAttempts: 2, baseDelayMs: 5, maxDelayMs: 10 },
  tombstoneTtlMs: 100,
  tombstoneCapacity: 20,
};

function lookup(recipientDomain = "recipient.invalid") {
  return { kind: "per-zone-domain" as const, reportToken: null, recipientDomain };
}

function authority(tenantId: string, recipientId = "recipient-a", revision = "revision-1") {
  return { tenantId, recipientId, revision } satisfies DurableInboxAuthority;
}

function adapter(
  ...results: Parameters<DurableInboxDirectoryAdapter["resolveExact"]> extends never
    ? never[]
    : unknown[]
) {
  const resolveExact = vi.fn();
  for (const result of results) resolveExact.mockResolvedValueOnce(result);
  return { resolveExact } as DurableInboxDirectoryAdapter;
}

function inboxWith(...results: unknown[]) {
  return createDurableInboxStateMachine(
    createInMemoryDurableInboxStore(),
    limits,
    adapter(...results),
  );
}

function persistedState(state: unknown): DurableInboxStateStore {
  return {
    transaction(operation) {
      return operation(state as never);
    },
  };
}

function persistedReadyState(
  authorityAttempts: number,
  publicationAttempts: number,
): DurableInboxStateStore {
  return persistedState({
    version: 3,
    records: [
      {
        r2Key: "raw/unknown/2026-08-28/corrupt-ready.eml",
        rawBytes: 1,
        lookup: lookup(),
        reservedAt: 0,
        expiresAt: PRE_ADMISSION_LIFECYCLE_MS,
        archiveCommitted: true,
        authority: authority("tenant-a"),
        authorityCurrent: true,
        phase: "ready",
        authorityRetry: { attempts: authorityAttempts, notBefore: 0 },
        publicationRetry: { attempts: publicationAttempts, notBefore: 0 },
        claim: null,
      },
    ],
    tombstones: [],
    tenantCursor: null,
    recipientCursorByTenant: {},
    nextClaimNumber: 1,
    shed: { "byte-capacity": 0, "object-capacity": 0, "active-identity-capacity": 0 },
  });
}

function reserve(inbox: ReturnType<typeof createDurableInboxStateMachine>, r2Key: string, now = 0) {
  return inbox.reserve({ r2Key, rawBytes: 1, lookup: lookup(), now });
}

async function commitAndResolve(
  inbox: ReturnType<typeof createDurableInboxStateMachine>,
  r2Key: string,
  now = 0,
) {
  expect(inbox.commitArchive({ r2Key, now })).toEqual({ status: "archive-committed", r2Key });
  await expect(inbox.resolveNextAuthority(now)).resolves.toMatchObject({
    status: "authorised",
    r2Key,
  });
}

describe("pre-Queue durable inbox state machine", () => {
  it("does not expose raw authority completion: the trusted adapter receives the persisted lookup", async () => {
    const directory = adapter({ status: "resolved", authority: authority("tenant-a") });
    const inbox = createDurableInboxStateMachine(
      createInMemoryDurableInboxStore(),
      limits,
      directory,
    );
    const r2Key = "raw/unknown/2026-08-28/a.eml";
    reserve(inbox, r2Key);
    expect(inbox.commitArchive({ r2Key, now: 0 })).toEqual({ status: "archive-committed", r2Key });
    await expect(inbox.resolveNextAuthority(0)).resolves.toEqual({ status: "authorised", r2Key });
    expect(directory.resolveExact).toHaveBeenCalledExactlyOnceWith(lookup());
    expect("applyAuthorityClaim" in inbox).toBe(false);
  });

  it("does not publish before archive commit, then requires current authority", async () => {
    const r2Key = "raw/unknown/2026-08-28/uncommitted.eml";
    const inbox = inboxWith(
      { status: "resolved", authority: authority("tenant-a") },
      { status: "resolved", authority: authority("tenant-a") },
    );
    reserve(inbox, r2Key);
    expect(inbox.claimNextPublication(0)).toEqual({ status: "empty" });
    await commitAndResolve(inbox, r2Key);
    expect(inbox.claimNextPublication(0)).toEqual({ status: "empty" });
    await expect(inbox.resolveNextAuthority(1)).resolves.toMatchObject({
      status: "authorised",
      r2Key,
    });
    expect(inbox.claimNextPublication(1)).toMatchObject({ status: "publication-claimed", r2Key });
  });

  it("sheds at byte, object, and authoritative active-identity capacity", async () => {
    const bytes = inboxWith();
    const tightBytes = createDurableInboxStateMachine(
      createInMemoryDurableInboxStore(),
      { ...limits, byteCapacity: 1 },
      adapter(),
    );
    reserve(tightBytes, "raw/unknown/2026-08-28/a.eml");
    expect(reserve(tightBytes, "raw/unknown/2026-08-28/b.eml")).toEqual({
      status: "shed",
      reason: "byte-capacity",
      metric: DURABLE_INBOX_SHED_METRIC,
      alertInput: { condition: "durable-inbox-capacity-shed", reason: "byte-capacity" },
    });
    expect(bytes.observe()).toMatchObject({ objectsReserved: 0 });

    const oneObject = createDurableInboxStateMachine(
      createInMemoryDurableInboxStore(),
      { ...limits, objectCapacity: 1 },
      adapter(),
    );
    reserve(oneObject, "raw/unknown/2026-08-28/object-a.eml");
    expect(reserve(oneObject, "raw/unknown/2026-08-28/object-b.eml")).toMatchObject({
      status: "shed",
      reason: "object-capacity",
      metric: DURABLE_INBOX_SHED_METRIC,
    });

    const identities = inboxWith(
      { status: "resolved", authority: authority("tenant-a") },
      { status: "resolved", authority: authority("tenant-b") },
    );
    const limited = createDurableInboxStateMachine(
      createInMemoryDurableInboxStore(),
      { ...limits, activeIdentityCapacity: 1 },
      adapter(
        { status: "resolved", authority: authority("tenant-a") },
        { status: "resolved", authority: authority("tenant-b") },
      ),
    );
    reserve(limited, "raw/unknown/2026-08-28/a.eml");
    reserve(limited, "raw/unknown/2026-08-28/b.eml");
    await commitAndResolve(limited, "raw/unknown/2026-08-28/a.eml");
    expect(limited.commitArchive({ r2Key: "raw/unknown/2026-08-28/b.eml", now: 0 })).toMatchObject({
      status: "archive-committed",
    });
    await expect(limited.resolveNextAuthority(0)).resolves.toMatchObject({
      status: "shed",
      reason: "active-identity-capacity",
    });
    expect(identities.observe()).toMatchObject({ objectsReserved: 0 });
  });

  it("rejects a changed full authority tuple and does not publish it", async () => {
    const inbox = inboxWith(
      { status: "resolved", authority: authority("tenant-a", "recipient-a", "revision-1") },
      { status: "resolved", authority: authority("tenant-a", "recipient-a", "revision-2") },
    );
    const r2Key = "raw/unknown/2026-08-28/moved.eml";
    reserve(inbox, r2Key);
    await commitAndResolve(inbox, r2Key);
    await expect(inbox.resolveNextAuthority(1)).resolves.toEqual({
      status: "authority-rejected",
      r2Key,
    });
    expect(inbox.claimNextPublication(1)).toEqual({ status: "empty" });
  });

  it("backs off an unavailable directory result while the quiet tenant advances", async () => {
    const attempts = new Map<string, number>();
    const directory: DurableInboxDirectoryAdapter = {
      async resolveExact(value) {
        const count = (attempts.get(value.recipientDomain) ?? 0) + 1;
        attempts.set(value.recipientDomain, count);
        if (value.recipientDomain === "hostile.invalid" && count === 2) {
          return { status: "unavailable" };
        }
        return {
          status: "resolved",
          authority: authority(
            value.recipientDomain === "hostile.invalid" ? "tenant-hostile" : "tenant-quiet",
          ),
        };
      },
    };
    const inbox = createDurableInboxStateMachine(
      createInMemoryDurableInboxStore(),
      limits,
      directory,
    );
    const hostile = "raw/unknown/2026-08-28/hostile.eml";
    const quiet = "raw/unknown/2026-08-28/quiet.eml";
    inbox.reserve({ r2Key: hostile, rawBytes: 1, lookup: lookup("hostile.invalid"), now: 0 });
    inbox.reserve({ r2Key: quiet, rawBytes: 1, lookup: lookup("quiet.invalid"), now: 0 });
    inbox.commitArchive({ r2Key: hostile, now: 0 });
    inbox.commitArchive({ r2Key: quiet, now: 0 });
    await inbox.resolveNextAuthority(0);
    await inbox.resolveNextAuthority(0);
    await expect(inbox.resolveNextAuthority(1)).resolves.toEqual({
      status: "authority-deferred",
      r2Key: hostile,
      retryAt: 6,
    });
    await expect(inbox.resolveNextAuthority(1)).resolves.toEqual({
      status: "authorised",
      r2Key: quiet,
    });
    expect(inbox.claimNextPublication(1)).toMatchObject({
      status: "publication-claimed",
      r2Key: quiet,
    });
  });

  it("recovers a crashed publication attempt with bounded backoff and releases capacity on success", async () => {
    const store = createInMemoryDurableInboxStore();
    const directory = adapter(
      { status: "resolved", authority: authority("tenant-a") },
      { status: "resolved", authority: authority("tenant-a") },
      { status: "resolved", authority: authority("tenant-a") },
    );
    const first = createDurableInboxStateMachine(store, limits, directory);
    const r2Key = "raw/unknown/2026-08-28/replay.eml";
    reserve(first, r2Key);
    await commitAndResolve(first, r2Key);
    await expect(first.resolveNextAuthority(1)).resolves.toMatchObject({
      status: "authorised",
      r2Key,
    });
    const claim = first.claimNextPublication(1);
    expect(claim.status).toBe("publication-claimed");
    if (claim.status !== "publication-claimed") throw new Error("expected claim");
    first.recordPublicationAttempt({ r2Key, claimId: claim.claimId, now: 1 });
    const afterCrash = createDurableInboxStateMachine(store, limits, directory);
    expect(afterCrash.recover(12)).toMatchObject({ publicationsRecovered: 1 });
    expect(afterCrash.claimNextPublication(17)).toEqual({ status: "empty" });
    await expect(afterCrash.resolveNextAuthority(17)).resolves.toEqual({
      status: "authorised",
      r2Key,
    });
    const retry = afterCrash.claimNextPublication(17);
    expect(retry).toMatchObject({ status: "publication-claimed", attempt: 2 });
    if (retry.status !== "publication-claimed") throw new Error("expected retry");
    afterCrash.recordPublicationAttempt({ r2Key, claimId: retry.claimId, now: 17 });
    expect(afterCrash.recordPublicationSuccess({ r2Key, claimId: retry.claimId, now: 17 })).toEqual(
      {
        status: "published",
        r2Key,
      },
    );
    expect(afterCrash.observe()).toMatchObject({ bytesReserved: 0, objectsReserved: 0 });
  });

  it("does not retry a failed publication after the recipient revision changes", async () => {
    const r2Key = "raw/unknown/2026-08-28/publication-moved.eml";
    const inbox = inboxWith(
      { status: "resolved", authority: authority("tenant-a", "recipient-a", "revision-1") },
      { status: "resolved", authority: authority("tenant-a", "recipient-a", "revision-1") },
      { status: "resolved", authority: authority("tenant-a", "recipient-a", "revision-2") },
    );
    reserve(inbox, r2Key);
    await commitAndResolve(inbox, r2Key);
    await expect(inbox.resolveNextAuthority(1)).resolves.toEqual({ status: "authorised", r2Key });
    const first = inbox.claimNextPublication(1);
    expect(first.status).toBe("publication-claimed");
    if (first.status !== "publication-claimed") throw new Error("expected publication claim");
    expect(inbox.recordPublicationFailure({ r2Key, claimId: first.claimId, now: 1 })).toEqual({
      status: "publication-deferred",
      r2Key,
      retryAt: 6,
    });
    expect(inbox.claimNextPublication(6)).toEqual({ status: "empty" });
    await expect(inbox.resolveNextAuthority(6)).resolves.toEqual({
      status: "authority-rejected",
      r2Key,
    });
    expect(inbox.claimNextPublication(6)).toEqual({ status: "empty" });
  });

  it("publishes distinct quiet-tenant payloads under sustained hostile backlog", async () => {
    const hostile = Array.from(
      { length: 4 },
      (_, index) => `raw/unknown/2026-08-28/hostile-${index}.eml`,
    );
    const quiet = ["raw/unknown/2026-08-28/quiet-1.eml", "raw/unknown/2026-08-28/quiet-2.eml"];
    const directory: DurableInboxDirectoryAdapter = {
      async resolveExact(value) {
        return value.recipientDomain === "hostile.invalid"
          ? { status: "resolved", authority: authority("tenant-hostile") }
          : { status: "resolved", authority: authority("tenant-quiet") };
      },
    };
    const inbox = createDurableInboxStateMachine(
      createInMemoryDurableInboxStore(),
      limits,
      directory,
    );
    for (const r2Key of hostile) {
      inbox.reserve({ r2Key, rawBytes: 1, lookup: lookup("hostile.invalid"), now: 0 });
      inbox.commitArchive({ r2Key, now: 0 });
    }
    for (const r2Key of quiet) {
      inbox.reserve({ r2Key, rawBytes: 1, lookup: lookup("quiet.invalid"), now: 0 });
      inbox.commitArchive({ r2Key, now: 0 });
    }
    for (let index = 0; index < 12; index += 1) {
      await expect(inbox.resolveNextAuthority(index)).resolves.toMatchObject({
        status: "authorised",
      });
    }

    const published: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const claim = inbox.claimNextPublication(20 + index);
      expect(claim.status).toBe("publication-claimed");
      if (claim.status !== "publication-claimed") throw new Error("expected publication claim");
      inbox.recordPublicationAttempt({
        r2Key: claim.r2Key,
        claimId: claim.claimId,
        now: 20 + index,
      });
      inbox.recordPublicationSuccess({
        r2Key: claim.r2Key,
        claimId: claim.claimId,
        now: 20 + index,
      });
      published.push(claim.r2Key);
    }
    expect(published).toContain(quiet[0]);
    expect(published).toContain(quiet[1]);
    expect(new Set(published).size).toBe(4);
  });

  it("keeps rejected and abandoned records until the fixed 24-hour lifecycle permits deletion", async () => {
    const inbox = inboxWith({ status: "unknown" });
    const r2Key = "raw/unknown/2026-08-28/retained.eml";
    reserve(inbox, r2Key);
    expect(inbox.commitArchive({ r2Key, now: 0 })).toMatchObject({ status: "archive-committed" });
    await expect(inbox.resolveNextAuthority(0)).resolves.toEqual({
      status: "authority-rejected",
      r2Key,
    });
    expect(inbox.claimExpiredDeletion(PRE_ADMISSION_LIFECYCLE_MS - 1)).toEqual({ status: "empty" });
    expect(inbox.claimExpiredDeletion(PRE_ADMISSION_LIFECYCLE_MS)).toMatchObject({
      status: "deletion-claimed",
      r2Key,
    });
  });

  it("safely reclaims an expired pre-commit reservation through a deletion claim", () => {
    const inbox = inboxWith();
    const r2Key = "raw/unknown/2026-08-28/precommit.eml";
    reserve(inbox, r2Key);
    expect(inbox.claimExpiredDeletion(PRE_ADMISSION_LIFECYCLE_MS - 1)).toEqual({ status: "empty" });
    const deletion = inbox.claimExpiredDeletion(PRE_ADMISSION_LIFECYCLE_MS);
    expect(deletion).toMatchObject({ status: "deletion-claimed", r2Key });
    if (deletion.status !== "deletion-claimed") throw new Error("expected deletion claim");
    expect(inbox.commitArchive({ r2Key, now: PRE_ADMISSION_LIFECYCLE_MS })).toEqual({
      status: "blocked",
      r2Key,
    });
    expect(
      inbox.finalizeDeletion({ r2Key, claimId: deletion.claimId, now: PRE_ADMISSION_LIFECYCLE_MS }),
    ).toEqual({
      status: "deleted",
      r2Key,
    });
  });

  it("fails closed on persisted phase and lifecycle corruption", () => {
    const corrupt: DurableInboxStateStore = {
      transaction(operation) {
        return operation({
          version: 2,
          records: [{ phase: "ready" }],
          tombstones: [],
          tenantCursor: null,
          recipientCursorByTenant: {},
          nextClaimNumber: 1,
          shed: { "byte-capacity": 0, "object-capacity": 0, "active-identity-capacity": 0 },
        } as never);
      },
    };
    const inbox = createDurableInboxStateMachine(corrupt, limits, adapter());
    expect(() => inbox.observe()).toThrow("durable inbox state is corrupt");
  });

  it("fails closed on an authority claim that falsely marks authority current", () => {
    const corrupt: DurableInboxStateStore = {
      transaction(operation) {
        return operation({
          version: 3,
          records: [
            {
              r2Key: "raw/unknown/2026-08-28/corrupt.eml",
              rawBytes: 1,
              lookup: lookup(),
              reservedAt: 0,
              expiresAt: PRE_ADMISSION_LIFECYCLE_MS,
              archiveCommitted: true,
              authority: authority("tenant-a"),
              authorityCurrent: true,
              phase: "authority-claiming",
              authorityRetry: { attempts: 0, notBefore: 0 },
              publicationRetry: { attempts: 0, notBefore: 0 },
              claim: {
                id: "authority:1",
                kind: "authority",
                previousPhase: "ready",
                expiresAt: 10,
              },
            },
          ],
          tombstones: [],
          tenantCursor: null,
          recipientCursorByTenant: {},
          nextClaimNumber: 2,
          shed: { "byte-capacity": 0, "object-capacity": 0, "active-identity-capacity": 0 },
        } as never);
      },
    };
    const inbox = createDurableInboxStateMachine(corrupt, limits, adapter());
    expect(() => inbox.observe()).toThrow("durable inbox state is corrupt");
  });

  it("fails closed before recovering a malformed publication claim", () => {
    const corrupt: DurableInboxStateStore = {
      transaction(operation) {
        return operation({
          version: 3,
          records: [
            {
              r2Key: "raw/unknown/2026-08-28/corrupt-publication.eml",
              rawBytes: 1,
              lookup: lookup(),
              reservedAt: 0,
              expiresAt: PRE_ADMISSION_LIFECYCLE_MS,
              archiveCommitted: true,
              authority: authority("tenant-a"),
              authorityCurrent: true,
              phase: "publication-claimed",
              authorityRetry: { attempts: 0, notBefore: 0 },
              publicationRetry: { attempts: 1, notBefore: 0 },
              claim: {
                id: "publication:1",
                kind: "publication",
                previousPhase: "awaiting-authority",
                expiresAt: 10,
              },
            },
          ],
          tombstones: [],
          tenantCursor: null,
          recipientCursorByTenant: {},
          nextClaimNumber: 2,
          shed: { "byte-capacity": 0, "object-capacity": 0, "active-identity-capacity": 0 },
        } as never);
      },
    };
    const inbox = createDurableInboxStateMachine(corrupt, limits, adapter());
    expect(() => inbox.recover(10)).toThrow("durable inbox state is corrupt");
  });

  it("fails closed before recovering a malformed deletion claim", () => {
    const corrupt: DurableInboxStateStore = {
      transaction(operation) {
        return operation({
          version: 3,
          records: [
            {
              r2Key: "raw/unknown/2026-08-28/corrupt-deletion.eml",
              rawBytes: 1,
              lookup: lookup(),
              reservedAt: 0,
              expiresAt: PRE_ADMISSION_LIFECYCLE_MS,
              archiveCommitted: true,
              authority: null,
              authorityCurrent: false,
              phase: "deletion-claimed",
              authorityRetry: { attempts: 0, notBefore: 0 },
              publicationRetry: { attempts: 0, notBefore: 0 },
              claim: {
                id: "deletion:1",
                kind: "deletion",
                previousPhase: "awaiting-authority",
                expiresAt: 10,
              },
            },
          ],
          tombstones: [],
          tenantCursor: null,
          recipientCursorByTenant: {},
          nextClaimNumber: 2,
          shed: { "byte-capacity": 0, "object-capacity": 0, "active-identity-capacity": 0 },
        } as never);
      },
    };
    const inbox = createDurableInboxStateMachine(corrupt, limits, adapter());
    expect(() => inbox.recover(10)).toThrow("durable inbox state is corrupt");
  });

  it("fails closed on an active claim whose number could be reissued", () => {
    const inbox = createDurableInboxStateMachine(
      persistedState({
        version: 3,
        records: [
          {
            r2Key: "raw/unknown/2026-08-28/corrupt-claim-number.eml",
            rawBytes: 1,
            lookup: lookup(),
            reservedAt: 0,
            expiresAt: PRE_ADMISSION_LIFECYCLE_MS,
            archiveCommitted: true,
            authority: authority("tenant-a"),
            authorityCurrent: true,
            phase: "publication-claimed",
            authorityRetry: { attempts: 0, notBefore: 0 },
            publicationRetry: { attempts: 1, notBefore: 0 },
            claim: {
              id: "publication:1",
              kind: "publication",
              previousPhase: "ready",
              expiresAt: 10,
            },
          },
        ],
        tombstones: [],
        tenantCursor: null,
        recipientCursorByTenant: {},
        nextClaimNumber: 1,
        shed: { "byte-capacity": 0, "object-capacity": 0, "active-identity-capacity": 0 },
      }),
      limits,
      adapter(),
    );
    expect(() => inbox.observe()).toThrow("durable inbox state is corrupt");
    expect(() => inbox.recover(10)).toThrow("durable inbox state is corrupt");
  });

  it("fails closed on a publication claim with no consumed publication attempt", () => {
    for (const phase of ["publication-claimed", "publication-attempted"] as const) {
      const inbox = createDurableInboxStateMachine(
        persistedState({
          version: 3,
          records: [
            {
              r2Key: `raw/unknown/2026-08-28/corrupt-${phase}.eml`,
              rawBytes: 1,
              lookup: lookup(),
              reservedAt: 0,
              expiresAt: PRE_ADMISSION_LIFECYCLE_MS,
              archiveCommitted: true,
              authority: authority("tenant-a"),
              authorityCurrent: true,
              phase,
              authorityRetry: { attempts: 0, notBefore: 0 },
              publicationRetry: { attempts: 0, notBefore: 0 },
              claim: {
                id: "publication:1",
                kind: "publication",
                previousPhase: "ready",
                expiresAt: 10,
              },
            },
          ],
          tombstones: [],
          tenantCursor: null,
          recipientCursorByTenant: {},
          nextClaimNumber: 2,
          shed: { "byte-capacity": 0, "object-capacity": 0, "active-identity-capacity": 0 },
        }),
        limits,
        adapter(),
      );
      expect(() => inbox.observe()).toThrow("durable inbox state is corrupt");
      expect(() => inbox.recover(10)).toThrow("durable inbox state is corrupt");
    }
  });

  it("rejects a ready record that has exhausted its publication retry budget", () => {
    const inbox = createDurableInboxStateMachine(
      persistedReadyState(0, limits.publicationRetry.maxAttempts),
      limits,
      adapter(),
    );
    expect(() => inbox.observe()).toThrow("durable inbox state is corrupt");
    expect(() => inbox.claimNextPublication(0)).toThrow("durable inbox state is corrupt");
  });

  it("rejects a ready record that has exhausted its authority retry budget", async () => {
    const inbox = createDurableInboxStateMachine(
      persistedReadyState(limits.authorityRetry.maxAttempts, 0),
      limits,
      adapter(),
    );
    expect(() => inbox.observe()).toThrow("durable inbox state is corrupt");
    await expect(inbox.resolveNextAuthority(0)).rejects.toThrow("durable inbox state is corrupt");
  });

  it("fails closed when current authority retained a failed re-verification attempt", () => {
    const inbox = createDurableInboxStateMachine(persistedReadyState(1, 0), limits, adapter());
    expect(() => inbox.observe()).toThrow("durable inbox state is corrupt");
    expect(() => inbox.claimNextPublication(0)).toThrow("durable inbox state is corrupt");
  });
});
