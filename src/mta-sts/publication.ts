import { DurableObject } from "cloudflare:workers";

import type { MtaStsPolicyDocument } from "../shared/types";
import { policyIdFromBody } from "./initial-preparation";
import { serializeMtaStsPolicy } from "./serving";

export const MTA_STS_PUBLICATION_LOCK_DEFAULT_LEASE_MS = 60_000;
export const MTA_STS_PUBLICATION_LOCK_MIN_LEASE_MS = 1_000;
export const MTA_STS_PUBLICATION_LOCK_MAX_LEASE_MS = 900_000;
const MTA_STS_PUBLICATION_LOCK_WAIT_MS = 120_000;

export interface MtaStsPublicationLock {
  readonly acquired: boolean;
  readonly leaseId: string | null;
  readonly expiresAt: number;
}

export interface MtaStsPublicationCoordinatorStub {
  acquireDomainLock(leaseMs: number): Promise<MtaStsPublicationLock>;
  renewDomainLock(leaseId: string, leaseMs: number): Promise<boolean>;
  releaseDomainLock(leaseId: string): Promise<boolean>;
}

export interface MtaStsPublicationCoordinatorNamespace {
  getByName(name: string): MtaStsPublicationCoordinatorStub;
}

type PublicationLockRow = Record<string, SqlStorageValue> & {
  lease_id: string;
  expires_at: number;
};

/**
 * One named object coordinates all publication transitions for one tenant/domain.
 * The caller holds its durable lease while doing the external DNS write and the
 * revision-bound D1 confirmation, so separate Worker instances cannot interleave
 * those two sides of publication.
 */
export class MtaStsPublicationCoordinator extends DurableObject<Cloudflare.AppEnv> {
  constructor(ctx: DurableObjectState, env: Cloudflare.AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS publication_lock (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          lease_id TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        )
      `);
    });
  }

  acquireDomainLock(leaseMs: number): Promise<MtaStsPublicationLock> {
    const now = Date.now();
    const current = this.#currentLock();
    if (current !== null && current.expires_at > now) {
      return Promise.resolve({
        acquired: false,
        leaseId: null,
        expiresAt: current.expires_at,
      });
    }
    if (current !== null) {
      this.ctx.storage.sql.exec(
        "DELETE FROM publication_lock WHERE singleton = 1 AND lease_id = ?",
        current.lease_id,
      );
    }
    const leaseId = crypto.randomUUID();
    const expiresAt = now + normalizedLeaseMs(leaseMs);
    this.ctx.storage.sql.exec(
      "INSERT INTO publication_lock (singleton, lease_id, expires_at) VALUES (1, ?, ?)",
      leaseId,
      expiresAt,
    );
    return Promise.resolve({ acquired: true, leaseId, expiresAt });
  }

  renewDomainLock(leaseId: string, leaseMs: number): Promise<boolean> {
    const normalizedLeaseId = requiredLeaseId(leaseId);
    const now = Date.now();
    const expiresAt = now + normalizedLeaseMs(leaseMs);
    const result = this.ctx.storage.sql.exec(
      `UPDATE publication_lock
       SET expires_at = ?
       WHERE singleton = 1 AND lease_id = ? AND expires_at > ?`,
      expiresAt,
      normalizedLeaseId,
      now,
    );
    return Promise.resolve(result.rowsWritten === 1);
  }

  releaseDomainLock(leaseId: string): Promise<boolean> {
    const normalizedLeaseId = requiredLeaseId(leaseId);
    const result = this.ctx.storage.sql.exec(
      "DELETE FROM publication_lock WHERE singleton = 1 AND lease_id = ?",
      normalizedLeaseId,
    );
    return Promise.resolve(result.rowsWritten === 1);
  }

  #currentLock(): PublicationLockRow | null {
    return (
      this.ctx.storage.sql
        .exec<PublicationLockRow>(
          "SELECT lease_id, expires_at FROM publication_lock WHERE singleton = 1",
        )
        .toArray()[0] ?? null
    );
  }
}

export interface MtaStsDnsWriter {
  publishPolicyId(domain: string, policyId: string): Promise<void>;
  /** Resolves successfully when the policy ID is already absent. */
  removePolicyId(domain: string): Promise<void>;
}

export interface MtaStsDiscoveryPublisher {
  writeMtaStsDiscovery(input: {
    readonly domain: string;
    readonly policyId: string | null;
  }): Promise<{
    readonly status:
      | "verified"
      | "already-verified"
      | "denied"
      | "conflict"
      | "stale-current"
      | "unavailable";
  }>;
}

export function createHostedMtaStsDnsWriter(publisher: MtaStsDiscoveryPublisher): MtaStsDnsWriter {
  return {
    async publishPolicyId(domain, policyId) {
      const result = await publisher.writeMtaStsDiscovery({ domain, policyId });
      if (result.status !== "verified" && result.status !== "already-verified") {
        throw new Error("Hosted MTA-STS discovery publication was not verified.");
      }
    },
    async removePolicyId(domain) {
      const result = await publisher.writeMtaStsDiscovery({ domain, policyId: null });
      if (result.status !== "verified" && result.status !== "already-verified") {
        throw new Error("Hosted MTA-STS discovery removal was not verified.");
      }
    },
  };
}

export interface MtaStsPolicyCandidate {
  tenantId: string;
  document: MtaStsPolicyDocument;
  createdAt: string;
  publishedAt: string | null;
}

export interface MtaStsPolicyVersion extends MtaStsPolicyCandidate {
  /** Persisted append-only history identity. */
  revision: number;
}

export interface MtaStsPolicyRepository {
  writeCandidate(version: MtaStsPolicyCandidate): Promise<boolean>;
  findVersion(
    tenantId: string,
    domain: string,
    policyId: string,
  ): Promise<MtaStsPolicyVersion | null>;
  findCurrent(tenantId: string, domain: string): Promise<MtaStsPolicyVersion | null>;
  markPublished(
    tenantId: string,
    domain: string,
    policyId: string,
    revision: number,
    publishedAt: string,
  ): Promise<boolean>;
  claimRemoval(
    tenantId: string,
    domain: string,
    policyId: string,
    revision: number,
  ): Promise<boolean>;
  deleteCurrent(
    tenantId: string,
    domain: string,
    policyId: string,
    revision: number,
  ): Promise<boolean>;
}

export interface MtaStsPublicationService {
  publish(
    tenantId: string,
    document: MtaStsPolicyDocument,
  ): Promise<{ status: "published" | "pending" }>;
  retry(
    tenantId: string,
    domain: string,
    policyId: string,
    expectedRevision?: number,
  ): Promise<{ status: "published" | "pending" }>;
  rollback(
    tenantId: string,
    domain: string,
    priorPolicyId: string,
  ): Promise<{ status: "published" | "pending" }>;
  beginRemoval(
    tenantId: string,
    domain: string,
    maxAge: number,
  ): Promise<{ status: "published" | "pending" }>;
  finalizeRemoval(
    tenantId: string,
    domain: string,
  ): Promise<{ status: "removed" | "pending" | "not-ready" }>;
}

export interface MtaStsPublicationOptions {
  /** Required durable cross-instance coordinator for the mounted service. */
  coordinator: MtaStsPublicationCoordinatorNamespace;
  now?: () => Date;
  /** Retained for source compatibility; policy IDs are content-derived. */
  nextPolicyId?: () => string;
  /** Maximum time held by one lease before a heartbeat renewal. */
  lockLeaseMs?: number;
}

export function createMtaStsPublicationService(
  repository: MtaStsPolicyRepository,
  dnsWriter: MtaStsDnsWriter,
  options: MtaStsPublicationOptions,
): MtaStsPublicationService {
  const now = options.now ?? (() => new Date());
  const lockLeaseMs = normalizedLeaseMs(
    options.lockLeaseMs ?? MTA_STS_PUBLICATION_LOCK_DEFAULT_LEASE_MS,
  );

  return {
    async publish(tenantId, document) {
      return withDomainLock(options.coordinator, tenantId, document.domain, lockLeaseMs, () =>
        publishDocument(repository, dnsWriter, tenantId, document, now),
      );
    },

    async retry(tenantId, domain, policyId, expectedRevision) {
      return withDomainLock(options.coordinator, tenantId, domain, lockLeaseMs, async () => {
        const version = await repository.findVersion(tenantId, domain, policyId);
        if (version === null) {
          throw new Error("MTA-STS policy version was not found.");
        }
        assertVersionIdentity(version, tenantId, domain);
        assertValidDocument(version.document);
        if (expectedRevision !== undefined && version.revision !== expectedRevision) {
          throw new Error("Pending MTA-STS policy revision does not match the request.");
        }
        const current = await repository.findCurrent(tenantId, domain);
        if (
          current?.document.policyId !== version.document.policyId ||
          current.revision !== version.revision
        ) {
          throw new Error("Pending MTA-STS policy is no longer the current served policy.");
        }
        if (version.publishedAt !== null) {
          return { status: "published" };
        }
        return publishPendingVersion(repository, dnsWriter, version, now);
      });
    },

    async rollback(tenantId, domain, priorPolicyId) {
      return withDomainLock(options.coordinator, tenantId, domain, lockLeaseMs, async () => {
        const prior = await repository.findVersion(tenantId, domain, priorPolicyId);
        if (prior === null) {
          throw new Error("MTA-STS policy version was not found.");
        }
        assertVersionIdentity(prior, tenantId, domain);
        assertValidDocument(prior.document);
        return publishDocument(
          repository,
          dnsWriter,
          tenantId,
          documentWithPolicyId(prior.document, await policyIdFromBody(prior.document.body)),
          now,
        );
      });
    },

    async beginRemoval(tenantId, domain, maxAge) {
      return withDomainLock(options.coordinator, tenantId, domain, lockLeaseMs, async () => {
        const current = await repository.findCurrent(tenantId, domain);
        if (current !== null) {
          assertVersionIdentity(current, tenantId, domain);
          assertValidDocument(current.document);
        }
        const draft = policyDocument({
          domain,
          policyId: "pending",
          mode: "none",
          mxPatterns: [],
          maxAge: Math.max(maxAge, current?.document.maxAge ?? maxAge),
        });
        return publishDocument(
          repository,
          dnsWriter,
          tenantId,
          {
            ...draft,
            policyId: await policyIdFromBody(draft.body),
          },
          now,
        );
      });
    },

    async finalizeRemoval(tenantId, domain) {
      return withDomainLock(options.coordinator, tenantId, domain, lockLeaseMs, async () => {
        const current = await repository.findCurrent(tenantId, domain);
        if (!matchesVersionIdentity(current, tenantId, domain)) {
          return { status: "not-ready" };
        }
        const publishedAt = current.publishedAt;
        if (
          current.document.mode !== "none" ||
          publishedAt === null ||
          !isValidDocument(current.document) ||
          !hasElapsed(publishedAt, current.document.maxAge, now())
        ) {
          return { status: "not-ready" };
        }
        const claimed = await repository.claimRemoval(
          tenantId,
          domain,
          current.document.policyId,
          current.revision,
        );
        if (!claimed) {
          return { status: "not-ready" };
        }
        try {
          await dnsWriter.removePolicyId(domain);
        } catch {
          return { status: "pending" };
        }
        const deleted = await repository.deleteCurrent(
          tenantId,
          domain,
          current.document.policyId,
          current.revision,
        );
        if (deleted) {
          return { status: "removed" };
        }
        const remaining = await repository.findCurrent(tenantId, domain);
        return remaining === null ? { status: "removed" } : { status: "not-ready" };
      });
    },
  };
}

async function publishDocument(
  repository: MtaStsPolicyRepository,
  dnsWriter: MtaStsDnsWriter,
  tenantId: string,
  document: MtaStsPolicyDocument,
  now: () => Date,
): Promise<{ status: "published" | "pending" }> {
  assertValidDocument(document);
  const version: MtaStsPolicyCandidate = {
    tenantId,
    document,
    createdAt: now().toISOString(),
    publishedAt: null,
  };
  const claimed = await repository.writeCandidate(version);
  if (!claimed) {
    throw new Error("MTA-STS policy publication is already pending.");
  }
  const persisted = await repository.findCurrent(tenantId, document.domain);
  if (
    persisted === null ||
    persisted.document.policyId !== document.policyId ||
    persisted.document.body !== document.body
  ) {
    throw new Error("MTA-STS policy publication lost its durable revision claim.");
  }
  return publishPendingVersion(repository, dnsWriter, persisted, now);
}

async function publishPendingVersion(
  repository: MtaStsPolicyRepository,
  dnsWriter: MtaStsDnsWriter,
  version: MtaStsPolicyVersion,
  now: () => Date,
): Promise<{ status: "published" | "pending" }> {
  try {
    await dnsWriter.publishPolicyId(version.document.domain, version.document.policyId);
  } catch {
    return { status: "pending" };
  }
  const marked = await repository.markPublished(
    version.tenantId,
    version.document.domain,
    version.document.policyId,
    version.revision,
    now().toISOString(),
  );
  if (marked) {
    return { status: "published" };
  }
  const current = await repository.findCurrent(version.tenantId, version.document.domain);
  if (
    current?.document.policyId === version.document.policyId &&
    current?.revision === version.revision &&
    current.publishedAt !== null
  ) {
    return { status: "published" };
  }
  await restoreDiscoveryForCurrent(
    repository,
    dnsWriter,
    version.tenantId,
    version.document.domain,
  );
  throw new Error("MTA-STS publication lost its durable coordination claim.");
}

async function restoreDiscoveryForCurrent(
  repository: MtaStsPolicyRepository,
  dnsWriter: MtaStsDnsWriter,
  tenantId: string,
  domain: string,
): Promise<void> {
  const current = await repository.findCurrent(tenantId, domain);
  if (current === null) {
    await dnsWriter.removePolicyId(domain);
    return;
  }
  assertVersionIdentity(current, tenantId, domain);
  assertValidDocument(current.document);
  await dnsWriter.publishPolicyId(domain, current.document.policyId);
}

function policyDocument(policy: Omit<MtaStsPolicyDocument, "body">): MtaStsPolicyDocument {
  return { ...policy, body: serializeMtaStsPolicy(policy) };
}

function documentWithPolicyId(
  document: MtaStsPolicyDocument,
  policyId: string,
): MtaStsPolicyDocument {
  return policyDocument({
    domain: document.domain,
    policyId,
    mode: document.mode,
    mxPatterns: document.mxPatterns,
    maxAge: document.maxAge,
  });
}

function assertValidDocument(document: MtaStsPolicyDocument): void {
  if (!isValidDocument(document)) {
    throw new Error("MTA-STS policy document is invalid.");
  }
}

function isValidDocument(document: MtaStsPolicyDocument): boolean {
  return (
    validDomain(document.domain) &&
    /^[A-Za-z0-9]{1,32}$/.test(document.policyId) &&
    validMode(document.mode) &&
    Number.isSafeInteger(document.maxAge) &&
    document.maxAge >= 0 &&
    document.maxAge <= 31_557_600 &&
    (document.mode === "none"
      ? document.mxPatterns.length === 0
      : document.mxPatterns.length > 0) &&
    document.mxPatterns.every(validMxPattern) &&
    document.body === serializeMtaStsPolicy(document)
  );
}

function assertVersionIdentity(
  version: MtaStsPolicyVersion,
  tenantId: string,
  domain: string,
): void {
  if (version.tenantId !== tenantId || version.document.domain !== domain) {
    throw new Error("MTA-STS policy version identity does not match the request.");
  }
}

function matchesVersionIdentity(
  version: MtaStsPolicyVersion | null,
  tenantId: string,
  domain: string,
): version is MtaStsPolicyVersion {
  return version?.tenantId === tenantId && version.document.domain === domain;
}

function validDomain(domain: string): boolean {
  return (
    domain.length >= 1 &&
    domain.length <= 253 &&
    domain === domain.toLowerCase() &&
    domain
      .split(".")
      .every(
        (label) =>
          label.length >= 1 &&
          label.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
      )
  );
}

function validMode(mode: string): mode is MtaStsPolicyDocument["mode"] {
  return mode === "none" || mode === "testing" || mode === "enforce";
}

function validMxPattern(pattern: string): boolean {
  const domain = pattern.startsWith("*.") ? pattern.slice(2) : pattern;
  return domain === domain.toLowerCase() && validDomain(domain);
}

async function withDomainLock<T>(
  coordinator: MtaStsPublicationCoordinatorNamespace,
  tenantId: string,
  domain: string,
  leaseMs: number,
  operation: () => Promise<T>,
): Promise<T> {
  const stub = coordinator.getByName(publicationCoordinatorName(tenantId, domain));
  const lease = await acquireDomainLock(stub, leaseMs);
  if (!lease.acquired || lease.leaseId === null) {
    throw new Error("MTA-STS publication coordinator did not grant a lease.");
  }
  const heartbeatMs = Math.max(MTA_STS_PUBLICATION_LOCK_MIN_LEASE_MS, Math.floor(leaseMs / 3));
  let renewalFailed = false;
  const heartbeat = setInterval(() => {
    void stub
      .renewDomainLock(lease.leaseId as string, leaseMs)
      .then((renewed) => {
        if (!renewed) renewalFailed = true;
      })
      .catch(() => {
        renewalFailed = true;
      });
  }, heartbeatMs);
  try {
    const result = await operation();
    if (renewalFailed) {
      throw new Error("MTA-STS publication coordinator lease renewal failed.");
    }
    return result;
  } finally {
    clearInterval(heartbeat);
    await stub.releaseDomainLock(lease.leaseId);
  }
}

async function acquireDomainLock(
  stub: MtaStsPublicationCoordinatorStub,
  leaseMs: number,
): Promise<MtaStsPublicationLock> {
  const deadline = Date.now() + MTA_STS_PUBLICATION_LOCK_WAIT_MS;
  let delayMs = 5;
  for (;;) {
    const lock = await stub.acquireDomainLock(leaseMs);
    if (lock.acquired && lock.leaseId !== null) return lock;
    if (Date.now() >= deadline) {
      throw new Error("MTA-STS publication coordinator lease acquisition timed out.");
    }
    const untilExpiry = Math.max(1, lock.expiresAt - Date.now());
    await delay(Math.min(delayMs, untilExpiry, 250));
    delayMs = Math.min(delayMs * 2, 250);
  }
}

function publicationCoordinatorName(tenantId: string, domain: string): string {
  return `mta-sts:${tenantId.length}:${tenantId}:${domain.length}:${domain}`;
}

function normalizedLeaseMs(value: number): number {
  if (!Number.isSafeInteger(value)) return MTA_STS_PUBLICATION_LOCK_DEFAULT_LEASE_MS;
  return Math.min(
    MTA_STS_PUBLICATION_LOCK_MAX_LEASE_MS,
    Math.max(MTA_STS_PUBLICATION_LOCK_MIN_LEASE_MS, value),
  );
}

function requiredLeaseId(value: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 128) {
    throw new Error("MTA-STS publication lease ID is invalid.");
  }
  return value;
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

function hasElapsed(publishedAt: string, maxAge: number, current: Date): boolean {
  const publishedAtMs = Date.parse(publishedAt);
  return Number.isFinite(publishedAtMs) && current.getTime() >= publishedAtMs + maxAge * 1_000;
}
