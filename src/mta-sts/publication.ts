import type { MtaStsPolicyDocument } from "../shared/types";
import { policyIdFromBody } from "./initial-preparation";
import { serializeMtaStsPolicy } from "./serving";

export interface MtaStsDnsWriter {
  publishPolicyId(domain: string, policyId: string): Promise<void>;
  /** Resolves successfully when the policy ID is already absent. */
  removePolicyId(domain: string): Promise<void>;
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
  now?: () => Date;
  /** Retained for source compatibility; policy IDs are content-derived. */
  nextPolicyId?: () => string;
}

export function createMtaStsPublicationService(
  repository: MtaStsPolicyRepository,
  dnsWriter: MtaStsDnsWriter,
  options: MtaStsPublicationOptions = {},
): MtaStsPublicationService {
  const now = options.now ?? (() => new Date());
  const locks = new Map<string, Promise<void>>();

  return {
    async publish(tenantId, document) {
      return withDomainLock(locks, tenantId, document.domain, () =>
        publishDocument(repository, dnsWriter, tenantId, document, now),
      );
    },

    async retry(tenantId, domain, policyId) {
      return withDomainLock(locks, tenantId, domain, async () => {
        const version = await repository.findVersion(tenantId, domain, policyId);
        if (version === null) {
          throw new Error("MTA-STS policy version was not found.");
        }
        assertVersionIdentity(version, tenantId, domain);
        assertValidDocument(version.document);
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
      return withDomainLock(locks, tenantId, domain, async () => {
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
      return withDomainLock(locks, tenantId, domain, async () => {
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
      return withDomainLock(locks, tenantId, domain, async () => {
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
  throw new Error("MTA-STS publication lost its durable coordination claim.");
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
  locks: Map<string, Promise<void>>,
  tenantId: string,
  domain: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = `${tenantId}\u0000${domain}`;
  const previous = locks.get(key) ?? Promise.resolve();
  let release: (() => void) | undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks.set(key, current);
  await previous;
  try {
    return await operation();
  } finally {
    release?.();
    if (locks.get(key) === current) {
      locks.delete(key);
    }
  }
}

function hasElapsed(publishedAt: string, maxAge: number, current: Date): boolean {
  const publishedAtMs = Date.parse(publishedAt);
  return Number.isFinite(publishedAtMs) && current.getTime() >= publishedAtMs + maxAge * 1_000;
}
