import { describe, expect, it, vi } from "vitest";

import {
  type DurableInboxSignal,
  emitCapacityShed,
  finalizeExpiredDurableInboxDeletion,
  publishDurableInboxClaim,
  runDurableInboxAlarmActions,
} from "../../../src/ingest/durable-inbox/object";
import {
  createDurableInboxStateMachine,
  DURABLE_INBOX_SHED_METRIC,
  type DurableInboxAuthority,
  type DurableInboxDirectoryAdapter,
  type DurableInboxStateStore,
  PRE_ADMISSION_LIFECYCLE_MS,
} from "../../../src/ingest/durable-inbox/state-machine";
import { createInMemoryDurableInboxStore } from "../../support/durable-inbox";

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
  it("cancels only uncommitted reservations and keeps committed archive references", () => {
    const inbox = inboxWith();
    const uncommitted = "raw/unknown/2026-08-28/uncommitted-cancel.eml";
    reserve(inbox, uncommitted);
    expect(inbox.cancelReservation({ r2Key: uncommitted, now: 1 })).toEqual({
      status: "cancelled",
      r2Key: uncommitted,
    });

    const committed = "raw/unknown/2026-08-28/committed-cancel.eml";
    reserve(inbox, committed);
    inbox.commitArchive({ r2Key: committed, now: 1 });
    expect(inbox.cancelReservation({ r2Key: committed, now: 2 })).toEqual({
      status: "blocked",
      r2Key: committed,
    });
    expect(inbox.observe()).toMatchObject({ objectsReserved: 1, bytesReserved: 1 });
  });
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

  it("resolves the exact committed ingress reservation before returning to SMTP", async () => {
    const directory = adapter({ status: "resolved", authority: authority("tenant-a") });
    const inbox = createDurableInboxStateMachine(
      createInMemoryDurableInboxStore(),
      limits,
      directory,
    );
    const earlier = "raw/unknown/2026-08-28/00-earlier.eml";
    const current = "raw/unknown/2026-08-28/99-current.eml";
    reserve(inbox, earlier);
    reserve(inbox, current);
    inbox.commitArchive({ r2Key: earlier, now: 0 });
    inbox.commitArchive({ r2Key: current, now: 0 });

    await expect(inbox.resolveAuthority(current, 0)).resolves.toEqual({
      status: "authorised",
      r2Key: current,
    });
    expect(directory.resolveExact).toHaveBeenCalledExactlyOnceWith(lookup());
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

  it("publishes bounded capacity-shed visibility through the durable signal sink", () => {
    const inbox = createDurableInboxStateMachine(
      createInMemoryDurableInboxStore(),
      { ...limits, byteCapacity: 1 },
      adapter(),
    );
    reserve(inbox, "raw/unknown/2026-08-28/shed-visible-a.eml");
    const result = reserve(inbox, "raw/unknown/2026-08-28/shed-visible-b.eml");
    const signals: DurableInboxSignal[] = [];

    emitCapacityShed(result, { emit: (signal) => signals.push(signal) });

    expect(signals).toEqual([
      {
        level: "error",
        event: "durable-inbox-capacity-shed",
        reason: "byte-capacity",
        metric: DURABLE_INBOX_SHED_METRIC,
      },
    ]);
  });

  it("signals actual Queue success, retry scheduling, and terminal abandonment", async () => {
    const admittedAuthority = authority(
      "tenant-a",
      "recipient-a",
      `ingest-address-v1:${"a".repeat(64)}`,
    );
    const metadata = {
      "envelope-from": "sender@example.invalid",
      "envelope-to": "recipient@example.invalid",
      "ingest-origin": "smtp",
      "message-id": "",
      "received-at": "2026-08-28T00:00:00.000Z",
      "raw-size": "1",
      sha256: "a".repeat(64),
    };
    const archive = { head: () => Promise.resolve({ customMetadata: metadata } as never) };
    const successfulSignals: DurableInboxSignal[] = [];
    const successful = inboxWith(
      { status: "resolved", authority: admittedAuthority },
      { status: "resolved", authority: admittedAuthority },
    );
    const successKey = "raw/unknown/2026-08-28/publication-success.eml";
    reserve(successful, successKey);
    await commitAndResolve(successful, successKey);
    await successful.resolveNextAuthority(1);
    const successClaim = successful.claimNextPublication(1);
    expect(successClaim.status).toBe("publication-claimed");
    if (successClaim.status !== "publication-claimed") throw new Error("expected claim");
    const send = vi.fn(() => Promise.resolve());
    await publishDurableInboxClaim({
      machine: successful,
      publication: successClaim,
      archive,
      queue: { send } as never,
      signalSink: { emit: (signal) => successfulSignals.push(signal) },
      now: 1,
      clock: () => 1,
    });
    expect(send).toHaveBeenCalledOnce();
    expect(successfulSignals).toEqual([
      {
        level: "info",
        event: "durable-inbox-queue-enqueued",
        r2Key: successKey,
        attempt: 1,
      },
    ]);

    const failedSignals: DurableInboxSignal[] = [];
    const failed = inboxWith(
      { status: "resolved", authority: admittedAuthority },
      { status: "resolved", authority: admittedAuthority },
      { status: "resolved", authority: admittedAuthority },
    );
    const failedKey = "raw/unknown/2026-08-28/publication-failed.eml";
    reserve(failed, failedKey);
    await commitAndResolve(failed, failedKey);
    await failed.resolveNextAuthority(1);
    const first = failed.claimNextPublication(1);
    if (first.status !== "publication-claimed") throw new Error("expected first claim");
    const failedQueue = { send: () => Promise.reject(new Error("queue unavailable")) } as never;
    await publishDurableInboxClaim({
      machine: failed,
      publication: first,
      archive,
      queue: failedQueue,
      signalSink: { emit: (signal) => failedSignals.push(signal) },
      now: 1,
      clock: () => 1,
    });
    await failed.resolveNextAuthority(6);
    const second = failed.claimNextPublication(6);
    if (second.status !== "publication-claimed") throw new Error("expected second claim");
    await publishDurableInboxClaim({
      machine: failed,
      publication: second,
      archive,
      queue: failedQueue,
      signalSink: { emit: (signal) => failedSignals.push(signal) },
      now: 6,
      clock: () => 6,
    });

    expect(failedSignals).toEqual([
      {
        level: "warn",
        event: "durable-inbox-publication-retry",
        r2Key: failedKey,
        attempt: 1,
        retryAt: 6,
      },
      {
        level: "error",
        event: "durable-inbox-publication-abandoned",
        r2Key: failedKey,
        attempt: 2,
      },
    ]);
  });

  it("allows existing occupancy to drain after limits are lowered without admitting growth", async () => {
    const store = createInMemoryDurableInboxStore();
    const directory = adapter(
      { status: "resolved", authority: authority("tenant-a") },
      { status: "resolved", authority: authority("tenant-b") },
      { status: "resolved", authority: authority("tenant-a") },
      { status: "resolved", authority: authority("tenant-b") },
    );
    const beforeLowering = createDurableInboxStateMachine(store, limits, directory);
    const first = "raw/unknown/2026-08-28/lowered-a.eml";
    const second = "raw/unknown/2026-08-28/lowered-b.eml";
    reserve(beforeLowering, first);
    reserve(beforeLowering, second);
    await commitAndResolve(beforeLowering, first);
    await commitAndResolve(beforeLowering, second);
    await expect(beforeLowering.resolveNextAuthority(1)).resolves.toMatchObject({
      status: "authorised",
      r2Key: first,
    });
    await expect(beforeLowering.resolveNextAuthority(1)).resolves.toMatchObject({
      status: "authorised",
      r2Key: second,
    });

    const lowered = createDurableInboxStateMachine(
      store,
      { ...limits, byteCapacity: 1, objectCapacity: 1, activeIdentityCapacity: 1 },
      directory,
    );
    expect(lowered.observe()).toMatchObject({
      bytesReserved: 2,
      objectsReserved: 2,
      activeIdentities: 2,
    });
    expect(lowered.nextActionAt(1)).toBe(1);
    expect(reserve(lowered, "raw/unknown/2026-08-28/lowered-new.eml", 1)).toMatchObject({
      status: "shed",
      reason: "byte-capacity",
    });

    for (const r2Key of [first, second]) {
      const claim = lowered.claimNextPublication(1);
      expect(claim).toMatchObject({ status: "publication-claimed", r2Key });
      if (claim.status !== "publication-claimed") throw new Error("expected publication claim");
      lowered.recordPublicationAttempt({ r2Key, claimId: claim.claimId, now: 1 });
      expect(lowered.recordPublicationSuccess({ r2Key, claimId: claim.claimId, now: 1 })).toEqual({
        status: "published",
        r2Key,
      });
    }
    expect(lowered.observe()).toMatchObject({
      bytesReserved: 0,
      objectsReserved: 0,
      activeIdentities: 0,
    });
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

  it("publishes ready quiet work before a hostile authority backlog can consume the alarm", async () => {
    const stableRevision = `ingest-address-v1:${"a".repeat(64)}`;
    const directory: DurableInboxDirectoryAdapter = {
      async resolveExact(value) {
        return {
          status: "resolved",
          authority:
            value.recipientDomain === "quiet.invalid"
              ? authority("tenant-quiet", "quiet", stableRevision)
              : authority("tenant-hostile", "hostile", stableRevision),
        };
      },
    };
    const inbox = createDurableInboxStateMachine(
      createInMemoryDurableInboxStore(),
      { ...limits, byteCapacity: 200, objectCapacity: 200 },
      directory,
    );
    for (let index = 0; index < 80; index += 1) {
      const r2Key = `raw/unknown/2026-08-28/hostile-backlog-${String(index).padStart(3, "0")}.eml`;
      inbox.reserve({ r2Key, rawBytes: 1, lookup: lookup("hostile.invalid"), now: 0 });
      inbox.commitArchive({ r2Key, now: 0 });
      await inbox.resolveAuthority(r2Key, 0);
    }
    const quiet = "raw/unknown/2026-08-28/quiet-ready.eml";
    inbox.reserve({ r2Key: quiet, rawBytes: 1, lookup: lookup("quiet.invalid"), now: 0 });
    inbox.commitArchive({ r2Key: quiet, now: 0 });
    await inbox.resolveAuthority(quiet, 0);
    await inbox.resolveAuthority(quiet, 0);

    const send = vi.fn(() => Promise.resolve());
    await runDurableInboxAlarmActions({
      machine: inbox,
      archive: {
        head: () =>
          Promise.resolve({
            customMetadata: {
              "envelope-from": "sender@example.invalid",
              "envelope-to": "quiet.invalid",
              "ingest-origin": "smtp",
              "message-id": "",
              "received-at": "2026-08-28T00:00:00.000Z",
              "raw-size": "1",
              sha256: "a".repeat(64),
            },
          } as never),
        delete: () => Promise.resolve(),
      },
      queue: { send } as never,
      database: {
        run: () => Promise.resolve({ changes: 0 }),
        all: () => Promise.resolve([]),
        batch: () => Promise.resolve(),
      },
      signalSink: { emit: () => undefined },
      clock: () => 1,
      maxActions: 1,
    });

    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ r2Key: quiet }));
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

  it("schedules a failed publication at its durable retry deadline", async () => {
    const r2Key = "raw/unknown/2026-08-28/publication-backoff.eml";
    const inbox = inboxWith(
      { status: "resolved", authority: authority("tenant-a") },
      { status: "resolved", authority: authority("tenant-a") },
    );
    reserve(inbox, r2Key);
    await commitAndResolve(inbox, r2Key);
    await expect(inbox.resolveNextAuthority(1)).resolves.toEqual({ status: "authorised", r2Key });
    const claim = inbox.claimNextPublication(1);
    expect(claim.status).toBe("publication-claimed");
    if (claim.status !== "publication-claimed") throw new Error("expected publication claim");
    expect(inbox.recordPublicationFailure({ r2Key, claimId: claim.claimId, now: 1 })).toEqual({
      status: "publication-deferred",
      r2Key,
      retryAt: 6,
    });

    expect(inbox.nextActionAt(1)).toBe(6);
  });

  it("publishes distinct quiet-tenant payloads while hostile admission continues", async () => {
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
    const admit = async (r2Key: string, recipientDomain: string, now: number) => {
      inbox.reserve({ r2Key, rawBytes: 1, lookup: lookup(recipientDomain), now });
      expect(inbox.commitArchive({ r2Key, now })).toEqual({
        status: "archive-committed",
        r2Key,
      });
      await expect(inbox.resolveAuthority(r2Key, now)).resolves.toMatchObject({
        status: "authorised",
        r2Key,
      });
      await expect(inbox.resolveAuthority(r2Key, now)).resolves.toMatchObject({
        status: "authorised",
        r2Key,
      });
    };
    for (const r2Key of hostile) await admit(r2Key, "hostile.invalid", 0);
    for (const r2Key of quiet) await admit(r2Key, "quiet.invalid", 0);

    const published: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const now = 20 + index;
      const claim = inbox.claimNextPublication(now);
      expect(claim.status).toBe("publication-claimed");
      if (claim.status !== "publication-claimed") throw new Error("expected publication claim");
      inbox.recordPublicationAttempt({ r2Key: claim.r2Key, claimId: claim.claimId, now });
      inbox.recordPublicationSuccess({ r2Key: claim.r2Key, claimId: claim.claimId, now });
      published.push(claim.r2Key);

      const continuingHostile = `raw/unknown/2026-08-28/hostile-continuing-${index}.eml`;
      await admit(continuingHostile, "hostile.invalid", now);
    }

    expect(published).toContain(quiet[0]);
    expect(published).toContain(quiet[1]);
    expect(new Set(published).size).toBe(4);
  });

  it("immediately releases capacity and schedules deletion for authority-rejected records and makes exhausted records eligible for replay", async () => {
    const tightInbox = createDurableInboxStateMachine(
      createInMemoryDurableInboxStore(),
      { ...limits, objectCapacity: 1, byteCapacity: 1 },
      adapter({ status: "unknown" }, { status: "resolved", authority: authority("tenant-a") }),
    );
    const rejectedKey = "raw/unknown/2026-08-28/rejected.eml";
    reserve(tightInbox, rejectedKey);
    expect(tightInbox.commitArchive({ r2Key: rejectedKey, now: 0 })).toMatchObject({
      status: "archive-committed",
    });
    await expect(tightInbox.resolveNextAuthority(0)).resolves.toEqual({
      status: "authority-rejected",
      r2Key: rejectedKey,
    });
    expect(tightInbox.observe()).toMatchObject({ bytesReserved: 0, objectsReserved: 0 });
    expect(tightInbox.nextActionAt(0)).toBe(0);

    // A legitimate message can immediately reserve capacity without waiting 24 hours.
    const legitimateKey = "raw/unknown/2026-08-28/legitimate.eml";
    expect(reserve(tightInbox, legitimateKey, 1)).toEqual({
      status: "reserved",
      r2Key: legitimateKey,
    });

    const deletion = tightInbox.claimExpiredDeletion(1);
    expect(deletion).toMatchObject({
      status: "deletion-claimed",
      r2Key: rejectedKey,
      archiveCommitted: true,
      authorityRejected: true,
    });
    if (deletion.status !== "deletion-claimed") throw new Error("expected deletion claim");
    const deletedKeys: string[] = [];
    const database = {
      run: vi.fn(() => Promise.resolve({ changes: 0 })),
      all: vi.fn(() => Promise.resolve([])),
      batch: vi.fn(() => Promise.resolve()),
    };
    await finalizeExpiredDurableInboxDeletion({
      machine: tightInbox,
      deletion,
      archive: {
        delete: async (key: string) => {
          deletedKeys.push(key);
        },
      },
      database,
      now: 1,
    });
    expect(deletedKeys).toEqual([rejectedKey]);
    expect(database.run).not.toHaveBeenCalled();

    // Accepted mail with exhausted retries is immediately eligible for replay.
    const abandonedInbox = inboxWith({ status: "unavailable" }, { status: "unavailable" });
    const abandonedKey = "raw/unknown/2026-08-28/abandoned.eml";
    reserve(abandonedInbox, abandonedKey);
    abandonedInbox.commitArchive({ r2Key: abandonedKey, now: 0 });
    await abandonedInbox.resolveNextAuthority(0);
    await abandonedInbox.resolveNextAuthority(5);
    expect(abandonedInbox.nextActionAt(5)).toBe(5);
    expect(abandonedInbox.claimExpiredDeletion(5)).toMatchObject({
      authorityRejected: false,
      status: "deletion-claimed",
      r2Key: abandonedKey,
      archiveCommitted: true,
    });
  });

  it("transfers accepted mail to replay after authority exhaustion, retrying a failed D1 handoff without deleting raw", async () => {
    const machine = inboxWith({ status: "unavailable" }, { status: "unavailable" });
    const r2Key = "raw/unknown/2026-08-28/deferred.eml";
    reserve(machine, r2Key);
    machine.commitArchive({ r2Key, now: 0 });
    await machine.resolveNextAuthority(0);
    await machine.resolveNextAuthority(5);
    const run = vi
      .fn(async () => ({ changes: 1 }))
      .mockRejectedValueOnce(new Error("D1 unavailable"));
    const remove = vi.fn(async () => {});
    const send = vi.fn(async () => {
      throw new Error("exhausted mail must use replay");
    });
    const alarm = (now: number) =>
      runDurableInboxAlarmActions({
        machine,
        archive: { head: async () => null, delete: remove },
        database: { run, all: async () => [], batch: async () => {} },
        queue: { send },
        signalSink: { emit: vi.fn() },
        clock: () => now,
      });
    await alarm(5);
    expect(run).toHaveBeenCalledOnce();
    expect(machine.observe().objectsReserved).toBe(1);
    await alarm(5 + limits.claimLeaseMs);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sql: expect.stringContaining("INSERT INTO pre_resolution_ingest_archive"),
        params: expect.arrayContaining([r2Key, "unknown"]),
      }),
    );
    expect(machine.observe().objectsReserved).toBe(0);
    await alarm(PRE_ADMISSION_LIFECYCLE_MS);
    expect(remove).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("hands an ambiguously accepted publication to reference-aware D1 retention", async () => {
    const store = createInMemoryDurableInboxStore();
    const directory = adapter(
      { status: "resolved", authority: authority("tenant-a") },
      { status: "resolved", authority: authority("tenant-a") },
      { status: "resolved", authority: authority("tenant-a") },
    );
    const inbox = createDurableInboxStateMachine(store, limits, directory);
    const r2Key = "raw/unknown/2026-08-28/accepted-before-crash.eml";
    reserve(inbox, r2Key);
    await commitAndResolve(inbox, r2Key);

    for (const now of [1, 16]) {
      await inbox.resolveNextAuthority(now);
      const claim = inbox.claimNextPublication(now);
      if (claim.status !== "publication-claimed") throw new Error("expected publication claim");
      inbox.recordPublicationAttempt({ r2Key, claimId: claim.claimId, now });
      inbox.recover(now + limits.claimLeaseMs);
    }

    const deletion = inbox.claimExpiredDeletion(PRE_ADMISSION_LIFECYCLE_MS);
    if (deletion.status !== "deletion-claimed") throw new Error("expected deletion claim");
    expect(deletion.archiveCommitted).toBe(true);
    const remove = vi.fn(() => Promise.resolve());
    const handoff = vi.fn(async () => ({ changes: 0 }));
    await finalizeExpiredDurableInboxDeletion({
      machine: inbox,
      deletion,
      archive: { delete: remove },
      database: {
        run: handoff,
        all: <T>() =>
          Promise.resolve([{ lifecycle_count: 0, report_count: 1, raw_present: 0 }] as T[]),
        batch: () => Promise.resolve(),
      },
      now: PRE_ADMISSION_LIFECYCLE_MS,
    });

    expect(handoff).toHaveBeenCalledWith(
      expect.objectContaining({
        sql: expect.stringContaining("INSERT INTO pre_resolution_ingest_archive"),
      }),
    );
    expect(remove).not.toHaveBeenCalled();
    expect(inbox.observe()).toMatchObject({ objectsReserved: 0 });
  });

  it("deletes an uncommitted archive at 24 hours without transferring it to replay", async () => {
    const machine = inboxWith();
    const r2Key = "raw/unknown/2026-08-28/uncommitted.eml";
    reserve(machine, r2Key);
    const remove = vi.fn(async () => {});
    const run = vi.fn(async () => ({ changes: 1 }));
    const send = vi.fn(async () => {
      throw new Error("uncommitted mail must not reach the queue");
    });
    const alarm = (now: number) =>
      runDurableInboxAlarmActions({
        machine,
        archive: { head: async () => null, delete: remove },
        database: { run, all: async () => [], batch: async () => {} },
        queue: { send },
        signalSink: { emit: vi.fn() },
        clock: () => now,
      });
    const deadline = 24 * 60 * 60 * 1000;
    expect(machine.nextActionAt(0)).toBe(deadline);
    await alarm(deadline - 1);
    expect(remove).not.toHaveBeenCalled();
    await alarm(deadline);
    await alarm(deadline + 1);
    expect(remove).toHaveBeenCalledExactlyOnceWith(r2Key);
    expect(machine.observe().objectsReserved).toBe(0);
    expect(run).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("safely reclaims an expired pre-commit reservation through a deletion claim", () => {
    const inbox = inboxWith();
    const r2Key = "raw/unknown/2026-08-28/precommit.eml";
    reserve(inbox, r2Key);
    expect(inbox.claimExpiredDeletion(PRE_ADMISSION_LIFECYCLE_MS - 1)).toEqual({ status: "empty" });
    const deletion = inbox.claimExpiredDeletion(PRE_ADMISSION_LIFECYCLE_MS);
    expect(deletion).toMatchObject({ status: "deletion-claimed", r2Key, archiveCommitted: false });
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
