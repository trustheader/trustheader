import type { IngestRecipientIdentity } from "../../shared/types";

export const FIXED_PRE_QUEUE_DURABLE_INBOX_ID = "pre-queue-durable-inbox-v1" as const;
export const PRE_ADMISSION_LIFECYCLE_MS = 24 * 60 * 60 * 1000;
export const DURABLE_INBOX_SHED_METRIC = "durable_inbox_shed_total" as const;

type Phase =
  | "reserved"
  | "awaiting-authority"
  | "authority-claiming"
  | "ready"
  | "publication-claimed"
  | "publication-attempted"
  | "authority-rejected"
  | "abandoned"
  | "deletion-claimed";
type ClaimKind = "authority" | "publication" | "deletion";
type ShedReason = "byte-capacity" | "object-capacity" | "active-identity-capacity";

export interface DurableInboxAuthority {
  readonly tenantId: string;
  readonly recipientId: string;
  readonly revision: string;
}

export type DurableInboxDirectoryResult =
  | { readonly status: "resolved"; readonly authority: DurableInboxAuthority }
  | { readonly status: "unavailable" }
  | { readonly status: "unknown" | "inactive" | "removed" | "ambiguous" };

/** Root-owned adapter: it alone resolves the persisted exact lookup through D1. */
export interface DurableInboxDirectoryAdapter {
  resolveExact(lookup: IngestRecipientIdentity): Promise<DurableInboxDirectoryResult>;
}

export interface RetryLimits {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export interface DurableInboxLimits {
  readonly byteCapacity: number;
  readonly objectCapacity: number;
  readonly activeIdentityCapacity: number;
  readonly claimLeaseMs: number;
  readonly authorityRetry: RetryLimits;
  readonly publicationRetry: RetryLimits;
  readonly tombstoneTtlMs: number;
  readonly tombstoneCapacity: number;
}

export interface DurableInboxStateStore {
  transaction<T>(operation: (state: DurableInboxState) => T): T;
}

export interface DurableInboxState {
  readonly version: 3;
  records: DurableInboxRecord[];
  tombstones: DurableInboxTombstone[];
  tenantCursor: string | null;
  recipientCursorByTenant: Record<string, string>;
  nextClaimNumber: number;
  shed: Record<ShedReason, number>;
}

export interface DurableInboxRecord {
  readonly r2Key: string;
  readonly rawBytes: number;
  readonly lookup: IngestRecipientIdentity;
  readonly reservedAt: number;
  readonly expiresAt: number;
  archiveCommitted: boolean;
  authority: DurableInboxAuthority | null;
  authorityCurrent: boolean;
  phase: Phase;
  authorityRetry: RetryState;
  publicationRetry: RetryState;
  claim: Claim | null;
}

export interface DurableInboxTombstone {
  readonly r2Key: string;
  readonly expiresAt: number;
}

interface RetryState {
  attempts: number;
  notBefore: number;
}

interface Claim {
  readonly id: string;
  readonly kind: ClaimKind;
  readonly previousPhase:
    | "reserved"
    | "awaiting-authority"
    | "ready"
    | "authority-rejected"
    | "abandoned";
  readonly expiresAt: number;
}

/** @public */
export function fixedPreQueueDurableInboxId(
  _untrustedCandidate?: unknown,
): typeof FIXED_PRE_QUEUE_DURABLE_INBOX_ID {
  return FIXED_PRE_QUEUE_DURABLE_INBOX_ID;
}

export function createDurableInboxStateMachine(
  store: DurableInboxStateStore,
  limits: DurableInboxLimits,
  directory: DurableInboxDirectoryAdapter,
) {
  assertLimits(limits);
  const transaction = <T>(operation: (state: DurableInboxState) => T): T =>
    store.transaction((state) => {
      assertState(state, limits);
      const result = operation(state);
      assertState(state, limits);
      return result;
    });

  return {
    reserve(input: {
      readonly r2Key: string;
      readonly rawBytes: number;
      readonly lookup: IngestRecipientIdentity;
      readonly now: number;
    }) {
      assertReservation(input);
      return transaction((state) => {
        reclaimTombstones(state, input.now);
        const existing = recordFor(state, input.r2Key);
        if (existing !== undefined) {
          if (existing.phase === "deletion-claimed")
            return { status: "blocked" as const, r2Key: input.r2Key };
          return sameReservation(existing, input)
            ? { status: "reserved" as const, r2Key: input.r2Key }
            : { status: "conflict" as const, r2Key: input.r2Key };
        }
        if (state.tombstones.some((entry) => entry.r2Key === input.r2Key)) {
          return { status: "blocked" as const, r2Key: input.r2Key };
        }
        const reason = capacityReason(state, input.rawBytes, limits);
        if (reason !== null) return shed(state, reason);
        state.records.push({
          r2Key: input.r2Key,
          rawBytes: input.rawBytes,
          lookup: copyLookup(input.lookup),
          reservedAt: input.now,
          expiresAt: input.now + PRE_ADMISSION_LIFECYCLE_MS,
          archiveCommitted: false,
          authority: null,
          authorityCurrent: false,
          phase: "reserved",
          authorityRetry: { attempts: 0, notBefore: input.now },
          publicationRetry: { attempts: 0, notBefore: input.now },
          claim: null,
        });
        return { status: "reserved" as const, r2Key: input.r2Key };
      });
    },

    commitArchive(input: { readonly r2Key: string; readonly now: number }) {
      assertKeyAndNow(input);
      return transaction((state) => {
        const record = recordFor(state, input.r2Key);
        if (
          record === undefined ||
          record.phase === "deletion-claimed" ||
          input.now >= record.expiresAt
        ) {
          return { status: "blocked" as const, r2Key: input.r2Key };
        }
        if (record.archiveCommitted)
          return { status: "archive-committed" as const, r2Key: input.r2Key };
        record.archiveCommitted = true;
        record.phase = "awaiting-authority";
        return { status: "archive-committed" as const, r2Key: input.r2Key };
      });
    },

    cancelReservation(input: { readonly r2Key: string; readonly now: number }) {
      assertKeyAndNow(input);
      return transaction((state) => {
        const record = recordFor(state, input.r2Key);
        if (record === undefined) return { status: "absent" as const, r2Key: input.r2Key };
        if (record.phase !== "reserved" || record.archiveCommitted) {
          return { status: "blocked" as const, r2Key: input.r2Key };
        }
        removeRecord(state, record.r2Key);
        return { status: "cancelled" as const, r2Key: input.r2Key };
      });
    },

    async resolveNextAuthority(now: number) {
      assertNow(now);
      const claim = transaction((state) => beginAuthorityClaim(state, now, limits));
      if (claim === null) return { status: "empty" as const };
      let result: DurableInboxDirectoryResult;
      try {
        result = await directory.resolveExact(copyLookup(claim.lookup));
      } catch {
        result = { status: "unavailable" };
      }
      return transaction((state) => applyDirectoryResult(state, claim, result, now, limits));
    },

    async resolveAuthority(r2Key: string, now: number) {
      assertKeyAndNow({ r2Key, now });
      const claim = transaction((state) => {
        const record = recordFor(state, r2Key);
        return record === undefined ? null : beginAuthorityClaimFor(state, record, now, limits);
      });
      if (claim === null) return { status: "empty" as const };
      let result: DurableInboxDirectoryResult;
      try {
        result = await directory.resolveExact(copyLookup(claim.lookup));
      } catch {
        result = { status: "unavailable" };
      }
      return transaction((state) => applyDirectoryResult(state, claim, result, now, limits));
    },

    claimNextPublication(now: number) {
      assertNow(now);
      return transaction((state) => {
        const record = nextReadyRecord(state, now, true);
        if (
          record === undefined ||
          record.authority === null ||
          !record.archiveCommitted ||
          !record.authorityCurrent
        ) {
          return { status: "empty" as const };
        }
        record.publicationRetry.attempts += 1;
        const claim = makeClaim(state, "publication", "ready", now, limits.claimLeaseMs);
        record.phase = "publication-claimed";
        record.claim = claim;
        advanceCursor(state, record.authority);
        return {
          status: "publication-claimed" as const,
          r2Key: record.r2Key,
          claimId: claim.id,
          attempt: record.publicationRetry.attempts,
          entry: {
            r2Key: record.r2Key,
            rawBytes: record.rawBytes,
            lookup: copyLookup(record.lookup),
            authority: copyAuthority(record.authority),
          },
        };
      });
    },

    recordPublicationAttempt(input: {
      readonly r2Key: string;
      readonly claimId: string;
      readonly now: number;
    }) {
      assertKeyAndNow(input);
      return transaction((state) => {
        const record = publicationRecord(state, input.r2Key, input.claimId);
        if (record === null) return { status: "stale-claim" as const, r2Key: input.r2Key };
        record.phase = "publication-attempted";
        return { status: "publication-attempted" as const, r2Key: input.r2Key };
      });
    },

    recordPublicationSuccess(input: {
      readonly r2Key: string;
      readonly claimId: string;
      readonly now: number;
    }) {
      assertKeyAndNow(input);
      return transaction((state) => {
        const record = publicationRecord(state, input.r2Key, input.claimId);
        if (record === null) return { status: "stale-claim" as const, r2Key: input.r2Key };
        removeRecord(state, record.r2Key);
        addTombstone(state, record.r2Key, input.now, limits);
        pruneCursors(state);
        return { status: "published" as const, r2Key: input.r2Key };
      });
    },

    recordPublicationFailure(input: {
      readonly r2Key: string;
      readonly claimId: string;
      readonly now: number;
    }) {
      assertKeyAndNow(input);
      return transaction((state) => {
        const record = publicationRecord(state, input.r2Key, input.claimId);
        if (record === null) return { status: "stale-claim" as const, r2Key: input.r2Key };
        record.claim = null;
        if (record.publicationRetry.attempts >= limits.publicationRetry.maxAttempts) {
          record.phase = "abandoned";
          record.authority = null;
          record.authorityCurrent = false;
          pruneCursors(state);
          return { status: "publication-abandoned" as const, r2Key: input.r2Key };
        }
        record.phase = "ready";
        record.authorityCurrent = false;
        record.publicationRetry.notBefore =
          input.now + retryDelay(record.publicationRetry.attempts, limits.publicationRetry);
        return {
          status: "publication-deferred" as const,
          r2Key: input.r2Key,
          retryAt: record.publicationRetry.notBefore,
        };
      });
    },

    claimExpiredDeletion(now: number) {
      assertNow(now);
      return transaction((state) => {
        const record = state.records
          .filter((candidate) => deletionEligible(candidate, now))
          .sort(byR2Key)[0];
        if (record === undefined) return { status: "empty" as const };
        return claimDeletion(state, record, now, limits.claimLeaseMs);
      });
    },

    claimDeletionFor(r2Key: string, now: number) {
      assertKeyAndNow({ r2Key, now });
      return transaction((state) => {
        const record = recordFor(state, r2Key);
        if (record === undefined || !deletionEligible(record, now)) {
          return { status: "empty" as const };
        }
        return claimDeletion(state, record, now, limits.claimLeaseMs);
      });
    },

    finalizeDeletion(input: {
      readonly r2Key: string;
      readonly claimId: string;
      readonly now: number;
    }) {
      assertKeyAndNow(input);
      return transaction((state) => {
        const record = recordFor(state, input.r2Key);
        if (record?.phase !== "deletion-claimed" || record.claim?.id !== input.claimId) {
          return { status: "stale-claim" as const, r2Key: input.r2Key };
        }
        removeRecord(state, record.r2Key);
        addTombstone(state, record.r2Key, input.now, limits);
        pruneCursors(state);
        return { status: "deleted" as const, r2Key: input.r2Key };
      });
    },

    recover(now: number) {
      assertNow(now);
      return transaction((state) => recoverClaims(state, now, limits));
    },

    observe() {
      return transaction((state) => observe(state));
    },

    nextActionAt(now: number) {
      assertNow(now);
      return transaction((state) => nextActionAt(state, now));
    },
  };
}

export function createInMemoryDurableInboxStore(): DurableInboxStateStore {
  const state = createEmptyDurableInboxState();
  return { transaction: <T>(operation: (value: DurableInboxState) => T): T => operation(state) };
}

export function createEmptyDurableInboxState(): DurableInboxState {
  return {
    version: 3,
    records: [],
    tombstones: [],
    tenantCursor: null,
    recipientCursorByTenant: {},
    nextClaimNumber: 1,
    shed: { "byte-capacity": 0, "object-capacity": 0, "active-identity-capacity": 0 },
  };
}

function nextActionAt(state: DurableInboxState, now: number): number | null {
  const candidates = state.records.map((record) => {
    if (record.claim !== null) return record.claim.expiresAt;
    if (record.phase === "authority-rejected" || record.phase === "abandoned") return now;
    if (record.phase === "awaiting-authority") return record.authorityRetry.notBefore;
    if (record.phase === "ready") {
      return Math.max(record.authorityRetry.notBefore, record.publicationRetry.notBefore);
    }
    return record.expiresAt;
  });
  return candidates.length === 0 ? null : Math.max(now, Math.min(...candidates));
}

function beginAuthorityClaim(state: DurableInboxState, now: number, limits: DurableInboxLimits) {
  const initial = state.records
    .filter(
      (record) => record.phase === "awaiting-authority" && record.authorityRetry.notBefore <= now,
    )
    .sort(byR2Key)[0];
  const record = initial ?? nextReadyRecord(state, now, false, true);
  return record === undefined ? null : beginAuthorityClaimFor(state, record, now, limits);
}

function beginAuthorityClaimFor(
  state: DurableInboxState,
  record: DurableInboxRecord,
  now: number,
  limits: DurableInboxLimits,
) {
  if (
    !record.archiveCommitted ||
    record.authorityRetry.notBefore > now ||
    (record.phase !== "awaiting-authority" && (record.phase !== "ready" || record.authorityCurrent))
  ) {
    return null;
  }
  const previous: "awaiting-authority" | "ready" =
    record.phase === "awaiting-authority" ? "awaiting-authority" : "ready";
  const claim = makeClaim(state, "authority", previous, now, limits.claimLeaseMs);
  record.phase = "authority-claiming";
  record.claim = claim;
  if (previous === "ready" && record.authority !== null) {
    record.authorityCurrent = false;
    advanceCursor(state, record.authority);
  }
  return { r2Key: record.r2Key, lookup: copyLookup(record.lookup), claimId: claim.id, previous };
}

function applyDirectoryResult(
  state: DurableInboxState,
  claim: {
    readonly r2Key: string;
    readonly claimId: string;
    readonly previous: "awaiting-authority" | "ready";
  },
  result: DurableInboxDirectoryResult,
  now: number,
  limits: DurableInboxLimits,
) {
  const record = recordFor(state, claim.r2Key);
  if (record?.phase !== "authority-claiming" || record.claim?.id !== claim.claimId) {
    return { status: "stale-claim" as const, r2Key: claim.r2Key };
  }
  if (result.status === "unavailable") {
    record.claim = null;
    record.authorityRetry.attempts += 1;
    if (record.authorityRetry.attempts >= limits.authorityRetry.maxAttempts) {
      record.phase = "abandoned";
      record.authority = null;
      record.authorityCurrent = false;
      pruneCursors(state);
      return { status: "authority-rejected" as const, r2Key: record.r2Key };
    }
    record.phase = claim.previous;
    record.authorityRetry.notBefore =
      now + retryDelay(record.authorityRetry.attempts, limits.authorityRetry);
    return {
      status: "authority-deferred" as const,
      r2Key: record.r2Key,
      retryAt: record.authorityRetry.notBefore,
    };
  }
  if (result.status !== "resolved") {
    record.phase = "authority-rejected";
    record.authority = null;
    record.authorityCurrent = false;
    record.claim = null;
    pruneCursors(state);
    return { status: "authority-rejected" as const, r2Key: record.r2Key };
  }
  assertAuthority(result.authority);
  if (claim.previous === "ready" && !sameAuthority(record.authority, result.authority)) {
    record.phase = "authority-rejected";
    record.authority = null;
    record.authorityCurrent = false;
    record.claim = null;
    pruneCursors(state);
    return { status: "authority-rejected" as const, r2Key: record.r2Key };
  }
  if (
    claim.previous === "awaiting-authority" &&
    activeIdentityExceeds(state, result.authority, limits)
  ) {
    record.phase = "authority-rejected";
    record.authority = null;
    record.authorityCurrent = false;
    record.claim = null;
    return shed(state, "active-identity-capacity");
  }
  record.authority = copyAuthority(result.authority);
  record.authorityCurrent = claim.previous === "ready";
  record.phase = "ready";
  record.claim = null;
  record.authorityRetry = { attempts: 0, notBefore: now };
  return { status: "authorised" as const, r2Key: record.r2Key };
}

function claimDeletion(
  state: DurableInboxState,
  record: DurableInboxRecord,
  now: number,
  leaseMs: number,
) {
  const authorityRejected = record.phase === "authority-rejected";
  const previous: "reserved" | "authority-rejected" | "abandoned" =
    record.phase === "reserved"
      ? "reserved"
      : authorityRejected
        ? "authority-rejected"
        : "abandoned";
  const claim = makeClaim(state, "deletion", previous, now, leaseMs);
  record.phase = "deletion-claimed";
  record.claim = claim;
  return {
    status: "deletion-claimed" as const,
    r2Key: record.r2Key,
    claimId: claim.id,
    archiveCommitted: record.archiveCommitted,
    reservedAt: record.reservedAt,
    authorityRejected,
  };
}

function deletionEligible(record: DurableInboxRecord, now: number): boolean {
  // Terminal records leave the inbox immediately. Only rejected or uncommitted raw is deleted.
  return (
    record.phase === "authority-rejected" ||
    record.phase === "abandoned" ||
    (record.expiresAt <= now && record.phase === "reserved")
  );
}

function recoverClaims(state: DurableInboxState, now: number, limits: DurableInboxLimits) {
  let authorityClaimsRecovered = 0;
  let publicationsRecovered = 0;
  let deletionsRecovered = 0;
  for (const record of state.records) {
    const claim = record.claim;
    if (claim === null || claim.expiresAt > now) continue;
    record.claim = null;
    if (claim.kind === "authority") {
      authorityClaimsRecovered += 1;
      record.authorityRetry.attempts += 1;
      record.authorityCurrent = false;
      if (record.authorityRetry.attempts >= limits.authorityRetry.maxAttempts) {
        record.phase = "abandoned";
        record.authority = null;
        record.authorityCurrent = false;
      } else {
        record.phase = claim.previousPhase;
        record.authorityRetry.notBefore =
          now + retryDelay(record.authorityRetry.attempts, limits.authorityRetry);
      }
    } else if (claim.kind === "publication") {
      publicationsRecovered += 1;
      if (record.publicationRetry.attempts >= limits.publicationRetry.maxAttempts) {
        record.phase = "abandoned";
        record.authority = null;
        record.authorityCurrent = false;
      } else {
        record.phase = "ready";
        record.authorityCurrent = false;
        record.publicationRetry.notBefore =
          now + retryDelay(record.publicationRetry.attempts, limits.publicationRetry);
      }
    } else {
      deletionsRecovered += 1;
      record.phase = claim.previousPhase;
    }
  }
  pruneCursors(state);
  return {
    authorityClaimsRecovered,
    publicationsRecovered,
    deletionsRecovered,
    tombstonesReclaimed: reclaimTombstones(state, now),
  };
}

function nextReadyRecord(
  state: DurableInboxState,
  now: number,
  requireCurrentAuthority = false,
  requireUncurrentAuthority = false,
): DurableInboxRecord | undefined {
  const ready = state.records.filter(
    (record) =>
      record.phase === "ready" &&
      record.archiveCommitted &&
      record.authority !== null &&
      (!requireCurrentAuthority || record.authorityCurrent) &&
      (!requireUncurrentAuthority || !record.authorityCurrent) &&
      record.authorityRetry.notBefore <= now &&
      record.publicationRetry.notBefore <= now,
  );
  if (ready.length === 0) return undefined;
  const tenants = [...new Set(ready.map((record) => record.authority?.tenantId ?? ""))].sort();
  const tenant = nextAfter(tenants, state.tenantCursor);
  const recipients = [
    ...new Set(
      ready
        .filter((record) => record.authority?.tenantId === tenant)
        .map((record) => record.authority?.recipientId ?? ""),
    ),
  ].sort();
  const recipient = nextAfter(recipients, state.recipientCursorByTenant[tenant] ?? null);
  return ready
    .filter(
      (record) =>
        record.authority?.tenantId === tenant && record.authority.recipientId === recipient,
    )
    .sort(byR2Key)[0];
}

function makeClaim(
  state: DurableInboxState,
  kind: ClaimKind,
  previousPhase: Claim["previousPhase"],
  now: number,
  leaseMs: number,
): Claim {
  const id = `${kind}:${state.nextClaimNumber}`;
  state.nextClaimNumber += 1;
  return { id, kind, previousPhase, expiresAt: now + leaseMs };
}

function publicationRecord(
  state: DurableInboxState,
  r2Key: string,
  claimId: string,
): DurableInboxRecord | null {
  const record = recordFor(state, r2Key);
  return record !== undefined &&
    (record.phase === "publication-claimed" || record.phase === "publication-attempted") &&
    record.claim?.id === claimId
    ? record
    : null;
}

function capacityReason(
  state: DurableInboxState,
  rawBytes: number,
  limits: DurableInboxLimits,
): ShedReason | null {
  const observation = observe(state);
  if (observation.bytesReserved + rawBytes > limits.byteCapacity) return "byte-capacity";
  if (observation.objectsReserved + 1 > limits.objectCapacity) return "object-capacity";
  return null;
}

function activeIdentityExceeds(
  state: DurableInboxState,
  authority: DurableInboxAuthority,
  limits: DurableInboxLimits,
): boolean {
  const identities = new Set(
    state.records
      .filter((record) => record.authority !== null)
      .map((record) => identity(record.authority as DurableInboxAuthority)),
  );
  const existingCount = identities.size;
  identities.add(identity(authority));
  return identities.size > limits.activeIdentityCapacity && identities.size > existingCount;
}

function holdsCapacity(record: DurableInboxRecord): boolean {
  return (
    record.phase !== "authority-rejected" &&
    !(record.phase === "deletion-claimed" && record.claim?.previousPhase === "authority-rejected")
  );
}

function observe(state: DurableInboxState) {
  const activeRecords = state.records.filter(holdsCapacity);
  return {
    bytesReserved: activeRecords.reduce((total, record) => total + record.rawBytes, 0),
    objectsReserved: activeRecords.length,
    activeIdentities: new Set(
      activeRecords
        .filter((record) => record.authority !== null)
        .map((record) => identity(record.authority as DurableInboxAuthority)),
    ).size,
    shed: { ...state.shed },
  };
}

function shed(state: DurableInboxState, reason: ShedReason) {
  state.shed[reason] += 1;
  return {
    status: "shed" as const,
    reason,
    metric: DURABLE_INBOX_SHED_METRIC,
    alertInput: { condition: "durable-inbox-capacity-shed" as const, reason },
  };
}

function recordFor(state: DurableInboxState, r2Key: string): DurableInboxRecord | undefined {
  return state.records.find((record) => record.r2Key === r2Key);
}

function removeRecord(state: DurableInboxState, r2Key: string): void {
  const index = state.records.findIndex((record) => record.r2Key === r2Key);
  if (index === -1) fail("durable inbox record disappeared");
  state.records.splice(index, 1);
}

function addTombstone(
  state: DurableInboxState,
  r2Key: string,
  now: number,
  limits: DurableInboxLimits,
): void {
  reclaimTombstones(state, now);
  state.tombstones.push({ r2Key, expiresAt: now + limits.tombstoneTtlMs });
  state.tombstones.sort(
    (left, right) => left.expiresAt - right.expiresAt || left.r2Key.localeCompare(right.r2Key),
  );
  while (state.tombstones.length > limits.tombstoneCapacity) state.tombstones.shift();
}

function reclaimTombstones(state: DurableInboxState, now: number): number {
  const count = state.tombstones.length;
  state.tombstones = state.tombstones.filter((tombstone) => tombstone.expiresAt > now);
  return count - state.tombstones.length;
}

function advanceCursor(state: DurableInboxState, authority: DurableInboxAuthority): void {
  state.tenantCursor = authority.tenantId;
  state.recipientCursorByTenant[authority.tenantId] = authority.recipientId;
  pruneCursors(state);
}

function pruneCursors(state: DurableInboxState): void {
  const active = new Map<string, Set<string>>();
  for (const record of state.records) {
    if (record.authority === null) continue;
    const recipients = active.get(record.authority.tenantId) ?? new Set<string>();
    recipients.add(record.authority.recipientId);
    active.set(record.authority.tenantId, recipients);
  }
  if (state.tenantCursor !== null && !active.has(state.tenantCursor)) state.tenantCursor = null;
  for (const [tenant, recipient] of Object.entries(state.recipientCursorByTenant)) {
    if (!active.get(tenant)?.has(recipient)) delete state.recipientCursorByTenant[tenant];
  }
}

function retryDelay(attempt: number, limits: RetryLimits): number {
  return Math.min(limits.baseDelayMs * 2 ** Math.max(0, attempt - 1), limits.maxDelayMs);
}

function sameReservation(
  record: DurableInboxRecord,
  input: { readonly rawBytes: number; readonly lookup: IngestRecipientIdentity },
): boolean {
  return (
    record.rawBytes === input.rawBytes &&
    JSON.stringify(record.lookup) === JSON.stringify(input.lookup)
  );
}

function sameAuthority(left: DurableInboxAuthority | null, right: DurableInboxAuthority): boolean {
  return (
    left !== null &&
    left.tenantId === right.tenantId &&
    left.recipientId === right.recipientId &&
    left.revision === right.revision
  );
}

function identity(authority: DurableInboxAuthority): string {
  return JSON.stringify([authority.tenantId, authority.recipientId]);
}

function nextAfter(values: readonly string[], cursor: string | null): string {
  const index = cursor === null ? -1 : values.indexOf(cursor);
  return values[(index + 1) % values.length] ?? fail("durable inbox scheduler is inconsistent");
}

function byR2Key(left: DurableInboxRecord, right: DurableInboxRecord): number {
  return left.r2Key.localeCompare(right.r2Key);
}

function copyLookup(value: IngestRecipientIdentity): IngestRecipientIdentity {
  return value.kind === "central-token"
    ? { ...value }
    : { kind: "per-zone-domain", reportToken: null, recipientDomain: value.recipientDomain };
}

function copyAuthority(value: DurableInboxAuthority): DurableInboxAuthority {
  return { tenantId: value.tenantId, recipientId: value.recipientId, revision: value.revision };
}

function assertReservation(value: unknown): asserts value is {
  r2Key: string;
  rawBytes: number;
  lookup: IngestRecipientIdentity;
  now: number;
} {
  if (!isRecord(value)) fail("durable inbox reservation is invalid");
  assertR2Key(value.r2Key);
  if (
    typeof value.rawBytes !== "number" ||
    !Number.isSafeInteger(value.rawBytes) ||
    value.rawBytes < 0
  )
    fail("durable inbox reservation is invalid");
  assertLookup(value.lookup);
  assertNow(value.now);
}

function assertKeyAndNow(
  value: unknown,
): asserts value is { r2Key: string; claimId?: string; now: number } {
  if (!isRecord(value)) fail("durable inbox claim is invalid");
  assertR2Key(value.r2Key);
  if (value.claimId !== undefined && !isText(value.claimId, 64))
    fail("durable inbox claim is invalid");
  assertNow(value.now);
}

function assertLimits(value: unknown): asserts value is DurableInboxLimits {
  if (!isRecord(value)) fail("durable inbox limits are invalid");
  for (const number of [
    value.byteCapacity,
    value.objectCapacity,
    value.activeIdentityCapacity,
    value.claimLeaseMs,
    value.tombstoneTtlMs,
    value.tombstoneCapacity,
  ]) {
    if (
      typeof number !== "number" ||
      !Number.isSafeInteger(number) ||
      number < 1 ||
      number > 1_000_000_000
    )
      fail("durable inbox limits are invalid");
  }
  assertRetryLimits(value.authorityRetry);
  assertRetryLimits(value.publicationRetry);
}

function assertRetryLimits(value: unknown): asserts value is RetryLimits {
  if (
    !isRecord(value) ||
    typeof value.maxAttempts !== "number" ||
    typeof value.baseDelayMs !== "number" ||
    typeof value.maxDelayMs !== "number" ||
    !Number.isSafeInteger(value.maxAttempts) ||
    !Number.isSafeInteger(value.baseDelayMs) ||
    !Number.isSafeInteger(value.maxDelayMs) ||
    value.maxAttempts < 1 ||
    value.maxAttempts > 100 ||
    value.baseDelayMs < 1 ||
    value.maxDelayMs < value.baseDelayMs ||
    value.maxDelayMs > PRE_ADMISSION_LIFECYCLE_MS
  )
    fail("durable inbox retry limits are invalid");
}

function assertState(
  state: unknown,
  limits: DurableInboxLimits,
): asserts state is DurableInboxState {
  if (
    !isRecord(state) ||
    state.version !== 3 ||
    !Array.isArray(state.records) ||
    !Array.isArray(state.tombstones) ||
    !isRecord(state.recipientCursorByTenant) ||
    !isRecord(state.shed) ||
    typeof state.nextClaimNumber !== "number" ||
    !Number.isSafeInteger(state.nextClaimNumber) ||
    state.nextClaimNumber < 1
  )
    fail("durable inbox state is corrupt");
  const keys = new Set<string>();
  const activeClaimIds = new Set<string>();
  const activeClaimNumbers = new Set<number>();
  let greatestActiveClaimNumber = 0;
  for (const record of state.records) {
    if (!isRecord(record)) fail("durable inbox state is corrupt");
    assertR2Key(record.r2Key);
    if (
      keys.has(record.r2Key) ||
      typeof record.rawBytes !== "number" ||
      !Number.isSafeInteger(record.rawBytes) ||
      record.rawBytes < 0 ||
      !isValidPhase(record.phase) ||
      typeof record.archiveCommitted !== "boolean"
    )
      fail("durable inbox state is corrupt");
    keys.add(record.r2Key);
    assertLookup(record.lookup);
    assertNow(record.reservedAt);
    assertNow(record.expiresAt);
    if (record.expiresAt !== record.reservedAt + PRE_ADMISSION_LIFECYCLE_MS)
      fail("durable inbox state is corrupt");
    assertRecordShape(record);
    const terminalRetryBudget = exhaustedRetryBudgetIsTerminal(record);
    assertRetryState(record.authorityRetry, limits.authorityRetry, terminalRetryBudget);
    assertCurrentAuthorityWasReverified(record);
    assertRetryState(
      record.publicationRetry,
      limits.publicationRetry,
      terminalRetryBudget || publicationClaimIsFinalAttempt(record),
    );
    assertActivePublicationHasAttempt(record);
    if (record.claim !== null) {
      const claimNumber = numericClaimId(record.claim);
      if (activeClaimIds.has(record.claim.id) || activeClaimNumbers.has(claimNumber))
        fail("durable inbox state is corrupt");
      activeClaimIds.add(record.claim.id);
      activeClaimNumbers.add(claimNumber);
      greatestActiveClaimNumber = Math.max(greatestActiveClaimNumber, claimNumber);
    }
  }
  if (state.nextClaimNumber <= greatestActiveClaimNumber) fail("durable inbox state is corrupt");
  // Runtime capacity may be lowered below persisted occupancy. That is an
  // admission constraint, not state corruption: existing work must remain
  // observable and drainable while every operation that would grow it sheds.
  if (state.tombstones.length > limits.tombstoneCapacity) fail("durable inbox state is corrupt");
  for (const tombstone of state.tombstones) {
    if (!isRecord(tombstone)) fail("durable inbox state is corrupt");
    assertR2Key(tombstone.r2Key);
    assertNow(tombstone.expiresAt);
    if (keys.has(tombstone.r2Key)) fail("durable inbox state is corrupt");
    keys.add(tombstone.r2Key);
  }
  for (const reason of shedReasons)
    if (
      typeof state.shed[reason] !== "number" ||
      !Number.isSafeInteger(state.shed[reason]) ||
      state.shed[reason] < 0
    )
      fail("durable inbox state is corrupt");
  if (state.tenantCursor !== null && !isText(state.tenantCursor, 256))
    fail("durable inbox state is corrupt");
  for (const [tenant, recipient] of Object.entries(state.recipientCursorByTenant))
    if (!isText(tenant, 256) || !isText(recipient, 320)) fail("durable inbox state is corrupt");
}

function assertRecordShape(value: unknown): asserts value is DurableInboxRecord {
  if (!isRecord(value)) fail("durable inbox state is corrupt");
  const record = value;
  if (record.authority !== null && record.authority !== undefined)
    assertAuthority(record.authority);
  if (record.claim !== null && record.claim !== undefined) assertClaim(record.claim);
  if (
    typeof record.authorityCurrent !== "boolean" ||
    record.authority === undefined ||
    record.claim === undefined
  )
    fail("durable inbox state is corrupt");
  const claiming =
    record.phase === "authority-claiming" ||
    record.phase === "publication-claimed" ||
    record.phase === "publication-attempted" ||
    record.phase === "deletion-claimed";
  if (claiming !== (record.claim !== null)) fail("durable inbox state is corrupt");
  if (
    record.phase === "reserved" &&
    (record.archiveCommitted ||
      record.authority !== null ||
      record.authorityCurrent ||
      record.claim !== null)
  )
    fail("durable inbox state is corrupt");
  if (
    record.phase === "awaiting-authority" &&
    (!record.archiveCommitted ||
      record.authority !== null ||
      record.authorityCurrent ||
      record.claim !== null)
  )
    fail("durable inbox state is corrupt");
  if (
    (record.phase === "publication-claimed" || record.phase === "publication-attempted") &&
    !record.authorityCurrent
  )
    fail("durable inbox state is corrupt");
  if (
    (record.phase === "ready" ||
      record.phase === "publication-claimed" ||
      record.phase === "publication-attempted") &&
    (!record.archiveCommitted || record.authority === null)
  )
    fail("durable inbox state is corrupt");
  if (
    (record.phase === "authority-rejected" || record.phase === "abandoned") &&
    (!record.archiveCommitted ||
      record.authority !== null ||
      record.authorityCurrent ||
      record.claim !== null)
  )
    fail("durable inbox state is corrupt");
  if (
    record.phase === "authority-claiming" &&
    (!record.archiveCommitted ||
      record.claim?.kind !== "authority" ||
      (record.claim?.previousPhase !== "awaiting-authority" &&
        record.claim?.previousPhase !== "ready") ||
      record.authorityCurrent ||
      (record.claim?.previousPhase === "awaiting-authority" && record.authority !== null) ||
      (record.claim?.previousPhase === "ready" && record.authority === null))
  )
    fail("durable inbox state is corrupt");
  if (
    (record.phase === "publication-claimed" || record.phase === "publication-attempted") &&
    (record.claim?.kind !== "publication" || record.claim.previousPhase !== "ready")
  )
    fail("durable inbox state is corrupt");
  if (
    record.phase === "deletion-claimed" &&
    (record.claim?.kind !== "deletion" ||
      (record.claim.previousPhase !== "reserved" &&
        record.claim.previousPhase !== "authority-rejected" &&
        record.claim.previousPhase !== "abandoned") ||
      (record.claim.previousPhase === "reserved" &&
        (record.archiveCommitted || record.authority !== null || record.authorityCurrent)) ||
      ((record.claim.previousPhase === "abandoned" ||
        record.claim.previousPhase === "authority-rejected") &&
        (!record.archiveCommitted || record.authority !== null || record.authorityCurrent)))
  )
    fail("durable inbox state is corrupt");
}

function exhaustedRetryBudgetIsTerminal(record: DurableInboxRecord): boolean {
  return (
    record.phase === "abandoned" ||
    (record.phase === "deletion-claimed" && record.claim?.previousPhase === "abandoned")
  );
}

function publicationClaimIsFinalAttempt(record: DurableInboxRecord): boolean {
  return record.phase === "publication-claimed" || record.phase === "publication-attempted";
}

function assertActivePublicationHasAttempt(record: DurableInboxRecord): void {
  if (publicationClaimIsFinalAttempt(record) && record.publicationRetry.attempts < 1)
    fail("durable inbox state is corrupt");
}

function assertCurrentAuthorityWasReverified(record: DurableInboxRecord): void {
  if (record.authorityCurrent && record.authorityRetry.attempts !== 0)
    fail("durable inbox state is corrupt");
}

function assertRetryState(
  value: unknown,
  limits: RetryLimits,
  exhaustedBudgetIsTerminal: boolean,
): asserts value is RetryState {
  if (
    !isRecord(value) ||
    typeof value.attempts !== "number" ||
    typeof value.notBefore !== "number" ||
    !Number.isSafeInteger(value.attempts) ||
    value.attempts < 0 ||
    value.attempts > limits.maxAttempts ||
    (value.attempts === limits.maxAttempts && !exhaustedBudgetIsTerminal) ||
    !Number.isSafeInteger(value.notBefore) ||
    value.notBefore < 0
  )
    fail("durable inbox state is corrupt");
}

function assertClaim(value: unknown): asserts value is Claim {
  if (
    !isRecord(value) ||
    (value.kind !== "authority" && value.kind !== "publication" && value.kind !== "deletion") ||
    !isValidClaimId(value.id, value.kind) ||
    (value.previousPhase !== "reserved" &&
      value.previousPhase !== "awaiting-authority" &&
      value.previousPhase !== "ready" &&
      value.previousPhase !== "authority-rejected" &&
      value.previousPhase !== "abandoned")
  )
    fail("durable inbox state is corrupt");
  assertNow(value.expiresAt);
}

function isValidClaimId(id: unknown, kind: unknown): id is string {
  if (!isText(id, 64) || typeof kind !== "string") return false;
  const match = /^(authority|publication|deletion):([1-9][0-9]*)$/u.exec(id);
  return match !== null && match[1] === kind && Number.isSafeInteger(Number(match[2]));
}

function numericClaimId(claim: Claim): number {
  return Number(claim.id.slice(claim.kind.length + 1));
}

function assertLookup(value: unknown): asserts value is IngestRecipientIdentity {
  if (!isRecord(value) || !isText(value.recipientDomain, 253))
    fail("durable inbox state is corrupt");
  if (
    value.kind === "central-token" &&
    typeof value.reportToken === "string" &&
    /^[0-9a-f]{48}$/u.test(value.reportToken)
  )
    return;
  if (value.kind === "per-zone-domain" && value.reportToken === null) return;
  fail("durable inbox state is corrupt");
}

function assertAuthority(value: unknown): asserts value is DurableInboxAuthority {
  if (
    !isRecord(value) ||
    !isText(value.tenantId, 256) ||
    !isText(value.recipientId, 320) ||
    !isText(value.revision, 256)
  )
    fail("durable inbox authority is invalid");
}

function assertR2Key(value: unknown): asserts value is string {
  if (!isText(value, 1024) || !value.startsWith("raw/") || value.includes(".."))
    fail("durable inbox state is corrupt");
}

function assertNow(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    fail("durable inbox state is corrupt");
}

const shedReasons = ["byte-capacity", "object-capacity", "active-identity-capacity"] as const;
function isValidPhase(value: unknown): value is Phase {
  return (
    typeof value === "string" &&
    [
      "reserved",
      "awaiting-authority",
      "authority-claiming",
      "ready",
      "publication-claimed",
      "publication-attempted",
      "authority-rejected",
      "abandoned",
      "deletion-claimed",
    ].includes(value)
  );
}
function isText(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    value.trim() === value &&
    !value.includes("\u0000")
  );
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function fail(message: string): never {
  throw new Error(message);
}
