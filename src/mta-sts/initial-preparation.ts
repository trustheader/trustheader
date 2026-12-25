import { parseMxRecord } from "../assessment/checks/mx/dns";
import type { MonitoredDomainStore } from "../data/domains";
import { normalizeMonitoredDomain } from "../domains/records";
import { defaultFetch } from "../shared/fetcher";
import type { DohJsonRecord, Resolver } from "../shared/resolver";
import type { MtaStsPolicyDocument } from "../shared/types";
import { fetchMtaStsPolicy, sameNormalizedMxSet } from "./incumbent-policy";
import type { MtaStsPolicyCandidate, MtaStsPolicyVersion } from "./publication";

export const INITIAL_MTA_STS_MAX_AGE_SECONDS = 86_400;

export type MtaStsInitialRepositoryState =
  | { readonly status: "absent" }
  | {
      readonly status: "present";
      readonly version: MtaStsPolicyVersion;
      readonly discovery: "pending" | "published";
      readonly publicationMarker: string;
      readonly everPublished?: boolean;
    }
  | {
      readonly status: "corrupt";
      readonly reason: "current" | "history" | "orphan" | "conflict";
    };

export type MtaStsInitialCommittedRefresh =
  | { readonly status: "refreshed"; readonly version: MtaStsPolicyVersion }
  | { readonly status: "conflict" };

export interface MtaStsInitialPreparationRepository {
  inspectInitial(tenantId: string, domain: string): Promise<MtaStsInitialRepositoryState>;
  createInitial(version: MtaStsPolicyCandidate): Promise<"created" | "already-present">;
  refreshInitial(
    expected: Extract<MtaStsInitialRepositoryState, { readonly status: "present" }>,
    replacement: MtaStsPolicyCandidate,
    options?: { readonly requireNeverPublished?: boolean },
  ): Promise<"refreshed" | "conflict">;
  refreshInitialWithCommittedVersion(
    expected: Extract<MtaStsInitialRepositoryState, { readonly status: "present" }>,
    replacement: MtaStsPolicyCandidate,
    options?: { readonly requireNeverPublished?: boolean },
  ): Promise<MtaStsInitialCommittedRefresh>;
  confirmInitialPublished(
    expected: Extract<MtaStsInitialRepositoryState, { readonly status: "present" }>,
    publishedAt: string,
  ): Promise<"confirmed" | "conflict">;
}

export interface MtaStsInitialPolicyView {
  readonly state: "absent" | "inactive" | "prepared";
  readonly domain: string;
  readonly discovery?: "pending" | "published";
  readonly policy?: {
    readonly id: string;
    readonly mode: MtaStsPolicyDocument["mode"];
    readonly mx: readonly string[];
    readonly maxAge: number;
    readonly body: string;
    readonly createdAt: string;
    readonly publishedAt: string | null;
    readonly revision: number;
  };
}

export interface MtaStsInitialPreparationResult {
  readonly view: MtaStsInitialPolicyView;
  readonly created: boolean;
}

export interface MtaStsInitialRefreshResult {
  readonly view: MtaStsInitialPolicyView;
  readonly refreshed: boolean;
}

export interface MtaStsInitialConfirmationResult {
  readonly view: MtaStsInitialPolicyView;
  readonly confirmed: boolean;
}

export interface MtaStsInitialPromotionResult {
  readonly view: MtaStsInitialPolicyView;
  readonly promoted: boolean;
}

export interface MtaStsInitialRollbackResult {
  readonly view: MtaStsInitialPolicyView;
  readonly reverted: boolean;
}

export interface MtaStsInitialPrePublicationEnforceResult {
  readonly view: MtaStsInitialPolicyView;
  readonly enforced: boolean;
}

export interface MtaStsInitialEnforceMaxAgeResult {
  readonly view: MtaStsInitialPolicyView;
  readonly changed: boolean;
}

export interface MtaStsInitialIncumbentlessEnforceResult {
  readonly view: MtaStsInitialPolicyView;
  readonly enforced: boolean;
}

export interface MtaStsInitialPreparationService {
  load(tenantId: string, domain: string): Promise<MtaStsInitialPolicyView>;
  prepare(tenantId: string, domain: string): Promise<MtaStsInitialPreparationResult>;
  enforceWithoutReadableIncumbent(
    tenantId: string,
    domain: string,
    maxAge: number,
  ): Promise<MtaStsInitialIncumbentlessEnforceResult>;
  refresh(
    tenantId: string,
    domain: string,
    expectedPolicyId: string,
    expectedRevision: number,
    maxAge: number,
  ): Promise<MtaStsInitialRefreshResult>;
  confirmPublished(
    tenantId: string,
    domain: string,
    expectedPolicyId: string,
    expectedRevision: number,
  ): Promise<MtaStsInitialConfirmationResult>;
  promote(
    tenantId: string,
    domain: string,
    expectedPolicyId: string,
    expectedRevision: number,
  ): Promise<MtaStsInitialPromotionResult>;
  revert(
    tenantId: string,
    domain: string,
    expectedPolicyId: string,
    expectedRevision: number,
  ): Promise<MtaStsInitialRollbackResult>;
  enforceBeforeFirstPublication(
    tenantId: string,
    domain: string,
    expectedPolicyId: string,
    expectedRevision: number,
    maxAge: number,
  ): Promise<MtaStsInitialPrePublicationEnforceResult>;
  setEnforceMaxAge(
    tenantId: string,
    domain: string,
    expectedPolicyId: string,
    expectedRevision: number,
    maxAge: number,
  ): Promise<MtaStsInitialEnforceMaxAgeResult>;
}

export interface MtaStsInitialPreparationServiceOptions {
  readonly repository: MtaStsInitialPreparationRepository;
  readonly domains: Pick<MonitoredDomainStore, "find">;
  readonly createResolver: () => Resolver;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
}

export class MtaStsInitialDomainNotFoundError extends Error {
  constructor() {
    super("Monitored domain not found");
    this.name = "MtaStsInitialDomainNotFoundError";
  }
}

export class MtaStsInitialInactiveDomainError extends Error {
  constructor() {
    super("Monitored domain is inactive");
    this.name = "MtaStsInitialInactiveDomainError";
  }
}

export class MtaStsInitialConsistencyError extends Error {
  constructor() {
    super("MTA-STS policy state is inconsistent");
    this.name = "MtaStsInitialConsistencyError";
  }
}

export class MtaStsInitialRefreshConflictError extends Error {
  constructor() {
    super("MTA-STS policy refresh conflicted with current state");
    this.name = "MtaStsInitialRefreshConflictError";
  }
}

export class MtaStsInitialWrongModeError extends Error {
  constructor() {
    super("MTA-STS policy mode does not allow this transition");
    this.name = "MtaStsInitialWrongModeError";
  }
}

export class MtaStsInitialStaleRevisionError extends Error {
  constructor() {
    super("MTA-STS policy revision is stale");
    this.name = "MtaStsInitialStaleRevisionError";
  }
}

export class MtaStsInitialPublicationRequiredError extends Error {
  constructor() {
    super("MTA-STS policy must be published and discovery-confirmed before transition");
    this.name = "MtaStsInitialPublicationRequiredError";
  }
}

export class MtaStsInitialDiscoveryMismatchError extends Error {
  constructor() {
    super("MTA-STS discovery does not carry the expected policy id");
    this.name = "MtaStsInitialDiscoveryMismatchError";
  }
}

export class MtaStsInitialDiscoveryUnavailableError extends Error {
  constructor() {
    super("MTA-STS discovery is temporarily unavailable");
    this.name = "MtaStsInitialDiscoveryUnavailableError";
  }
}

export class MtaStsInitialMxValidationError extends Error {
  constructor(message = "The published MX state is invalid") {
    super(message);
    this.name = "MtaStsInitialMxValidationError";
  }
}

/** The resolver could not establish a conclusive current MX answer. */
export class MtaStsInitialMxUnavailableError extends MtaStsInitialMxValidationError {
  constructor() {
    super("The published MX state is temporarily unavailable");
    this.name = "MtaStsInitialMxUnavailableError";
  }
}

export class MtaStsInitialInvalidMaxAgeError extends Error {
  constructor() {
    super("MTA-STS max_age is outside the permitted range");
    this.name = "MtaStsInitialInvalidMaxAgeError";
  }
}

export class MtaStsInitialConcurrentTransitionError extends Error {
  constructor() {
    super("MTA-STS policy transition conflicted with current state");
    this.name = "MtaStsInitialConcurrentTransitionError";
  }
}

export class MtaStsInitialAlreadyPublishedError extends Error {
  constructor() {
    super("MTA-STS policy has already been published");
    this.name = "MtaStsInitialAlreadyPublishedError";
  }
}

export class MtaStsInitialIncumbentUnreadableError extends Error {
  constructor() {
    super("Incumbent MTA-STS policy is unreadable");
    this.name = "MtaStsInitialIncumbentUnreadableError";
  }
}

export class MtaStsInitialReadableIncumbentError extends Error {
  constructor() {
    super("A readable incumbent MTA-STS policy exists");
    this.name = "MtaStsInitialReadableIncumbentError";
  }
}

export class MtaStsInitialIncumbentNotEnforceError extends Error {
  constructor() {
    super("Incumbent MTA-STS policy is not enforce");
    this.name = "MtaStsInitialIncumbentNotEnforceError";
  }
}

export class MtaStsInitialIncumbentMxMismatchError extends Error {
  constructor() {
    super("Incumbent MTA-STS MX set does not match current MX");
    this.name = "MtaStsInitialIncumbentMxMismatchError";
  }
}

export function createMtaStsInitialPreparationService(
  options: MtaStsInitialPreparationServiceOptions,
): MtaStsInitialPreparationService {
  const now = options.now ?? (() => new Date());
  const fetcher = options.fetch ?? defaultFetch;

  return {
    async load(tenantId, domain) {
      const normalizedDomain = normalizeRequestedDomain(domain);
      const monitored = await findOwnedDomain(options.domains, tenantId, normalizedDomain);
      if (monitored.is_active !== 1) {
        return { state: "inactive", domain: normalizedDomain };
      }
      const current = await inspectOrThrow(options.repository, tenantId, normalizedDomain);
      if (current.status === "present") return viewFromCurrent(normalizedDomain, current);
      return { state: "absent", domain: normalizedDomain };
    },

    async prepare(tenantId, domain) {
      const normalizedDomain = normalizeRequestedDomain(domain);
      const monitored = await findOwnedDomain(options.domains, tenantId, normalizedDomain);
      if (monitored.is_active !== 1) throw new MtaStsInitialInactiveDomainError();
      const current = await inspectOrThrow(options.repository, tenantId, normalizedDomain);
      if (current.status === "present") {
        return {
          view: viewFromCurrent(normalizedDomain, current),
          created: false,
        };
      }

      const document = await generateInitialTestingPolicy(
        normalizedDomain,
        options.createResolver(),
      );
      const createdAt = now();
      if (Number.isNaN(createdAt.getTime())) {
        throw new MtaStsInitialConsistencyError();
      }
      const version: MtaStsPolicyCandidate = {
        tenantId,
        document,
        createdAt: createdAt.toISOString(),
        publishedAt: null,
      };
      const outcome = await options.repository.createInitial(version);
      const after = await inspectOrThrow(options.repository, tenantId, normalizedDomain);
      if (after.status !== "present") {
        throw new MtaStsInitialConsistencyError();
      }
      if (outcome === "created" && !sameVersion(after.version, version)) {
        throw new MtaStsInitialConsistencyError();
      }
      return {
        view: viewFromCurrent(normalizedDomain, after),
        created: outcome === "created",
      };
    },

    async enforceWithoutReadableIncumbent(tenantId, domain, maxAge) {
      const normalizedDomain = normalizeRequestedDomain(domain);
      const monitored = await findOwnedDomain(options.domains, tenantId, normalizedDomain);
      if (monitored.is_active !== 1) throw new MtaStsInitialInactiveDomainError();
      assertValidMaxAge(maxAge);
      const current = await inspectOrThrow(options.repository, tenantId, normalizedDomain);
      if (current.status !== "absent") throw new MtaStsInitialRefreshConflictError();

      const document = await generateInitialTestingPolicy(
        normalizedDomain,
        options.createResolver(),
        maxAge,
        "enforce",
      );
      if ((await fetchMtaStsPolicy(normalizedDomain, fetcher, options.createResolver())) !== null) {
        throw new MtaStsInitialReadableIncumbentError();
      }
      const createdAt = now();
      if (Number.isNaN(createdAt.getTime())) throw new MtaStsInitialConsistencyError();
      const version: MtaStsPolicyCandidate = {
        tenantId,
        document,
        createdAt: createdAt.toISOString(),
        publishedAt: null,
      };
      if ((await options.repository.createInitial(version)) !== "created") {
        throw new MtaStsInitialConcurrentTransitionError();
      }
      const after = await inspectOrThrow(options.repository, tenantId, normalizedDomain);
      if (
        after.status !== "present" ||
        after.discovery !== "pending" ||
        !sameVersion(after.version, version)
      ) {
        throw new MtaStsInitialConsistencyError();
      }
      return { view: viewFromCurrent(normalizedDomain, after), enforced: true };
    },

    async refresh(tenantId, domain, expectedPolicyId, expectedRevision, maxAge) {
      const normalizedDomain = normalizeRequestedDomain(domain);
      const monitored = await findOwnedDomain(options.domains, tenantId, normalizedDomain);
      if (monitored.is_active !== 1) throw new MtaStsInitialInactiveDomainError();
      if (!Number.isSafeInteger(maxAge) || maxAge < 300 || maxAge > 31_557_600) {
        throw new MtaStsInitialConsistencyError();
      }
      const current = await inspectOrThrow(options.repository, tenantId, normalizedDomain);
      if (
        current.status !== "present" ||
        current.version.document.mode !== "testing" ||
        current.discovery !== "published" ||
        current.publicationMarker.startsWith("removing:") ||
        current.version.document.policyId !== expectedPolicyId ||
        current.version.revision !== expectedRevision ||
        (await policyIdFromBody(current.version.document.body)) !== expectedPolicyId
      ) {
        throw new MtaStsInitialRefreshConflictError();
      }

      const document = await generateInitialTestingPolicy(
        normalizedDomain,
        options.createResolver(),
        maxAge,
      );
      if (document.body === current.version.document.body) {
        return {
          view: viewFromCurrent(normalizedDomain, current),
          refreshed: false,
        };
      }
      if (document.policyId === expectedPolicyId) {
        throw new MtaStsInitialRefreshConflictError();
      }
      const refreshedAt = now();
      if (Number.isNaN(refreshedAt.getTime())) throw new MtaStsInitialConsistencyError();
      const replacement: MtaStsPolicyCandidate = {
        tenantId,
        document,
        createdAt: refreshedAt.toISOString(),
        publishedAt: null,
      };
      if ((await options.repository.refreshInitial(current, replacement)) !== "refreshed") {
        throw new MtaStsInitialRefreshConflictError();
      }
      const after = await inspectOrThrow(options.repository, tenantId, normalizedDomain);
      if (
        after.status !== "present" ||
        after.discovery !== "pending" ||
        !sameVersion(after.version, replacement)
      ) {
        throw new MtaStsInitialConsistencyError();
      }
      return {
        view: viewFromCurrent(normalizedDomain, after),
        refreshed: true,
      };
    },

    async promote(tenantId, domain, expectedPolicyId, expectedRevision) {
      const result = await transitionPolicy(
        options,
        tenantId,
        domain,
        expectedPolicyId,
        expectedRevision,
        "testing",
        "enforce",
        now,
      );
      return { view: result.view, promoted: true };
    },

    async revert(tenantId, domain, expectedPolicyId, expectedRevision) {
      const result = await transitionPolicy(
        options,
        tenantId,
        domain,
        expectedPolicyId,
        expectedRevision,
        "enforce",
        "testing",
        now,
      );
      return { view: result.view, reverted: true };
    },

    async enforceBeforeFirstPublication(
      tenantId,
      domain,
      expectedPolicyId,
      expectedRevision,
      maxAge,
    ) {
      const normalizedDomain = normalizeRequestedDomain(domain);
      const monitored = await findOwnedDomain(options.domains, tenantId, normalizedDomain);
      if (monitored.is_active !== 1) throw new MtaStsInitialInactiveDomainError();
      assertValidMaxAge(maxAge);
      const current = await inspectOrThrow(options.repository, tenantId, normalizedDomain);
      if (current.status !== "present" || current.version.document.mode !== "testing") {
        throw new MtaStsInitialWrongModeError();
      }
      if (
        current.version.document.policyId !== expectedPolicyId ||
        current.version.revision !== expectedRevision
      ) {
        throw new MtaStsInitialStaleRevisionError();
      }
      if ((await policyIdFromBody(current.version.document.body)) !== expectedPolicyId) {
        throw new MtaStsInitialConsistencyError();
      }
      if (current.everPublished === true) throw new MtaStsInitialAlreadyPublishedError();
      if (
        current.discovery !== "pending" ||
        current.publicationMarker !== `pending:${expectedPolicyId}`
      ) {
        throw new MtaStsInitialConcurrentTransitionError();
      }

      const document = await generateInitialTestingPolicy(
        normalizedDomain,
        options.createResolver(),
        maxAge,
        "enforce",
      );
      const incumbent = await fetchMtaStsPolicy(
        normalizedDomain,
        fetcher,
        options.createResolver(),
      );
      if (incumbent === null) throw new MtaStsInitialIncumbentUnreadableError();
      if (incumbent.mode !== "enforce") throw new MtaStsInitialIncumbentNotEnforceError();
      if (!sameNormalizedMxSet(incumbent.mxPatterns, document.mxPatterns)) {
        throw new MtaStsInitialIncumbentMxMismatchError();
      }
      const transitionedAt = now();
      if (Number.isNaN(transitionedAt.getTime())) throw new MtaStsInitialConsistencyError();
      const replacement: MtaStsPolicyCandidate = {
        tenantId,
        document,
        createdAt: transitionedAt.toISOString(),
        publishedAt: null,
      };
      const committed = await options.repository.refreshInitialWithCommittedVersion(
        current,
        replacement,
        { requireNeverPublished: true },
      );
      if (committed.status !== "refreshed") {
        throw new MtaStsInitialConcurrentTransitionError();
      }
      return {
        view: viewFromCommittedVersion(normalizedDomain, committed.version),
        enforced: true,
      };
    },

    async setEnforceMaxAge(tenantId, domain, expectedPolicyId, expectedRevision, maxAge) {
      const normalizedDomain = normalizeRequestedDomain(domain);
      const monitored = await findOwnedDomain(options.domains, tenantId, normalizedDomain);
      if (monitored.is_active !== 1) throw new MtaStsInitialInactiveDomainError();
      assertValidMaxAge(maxAge);
      const current = await inspectOrThrow(options.repository, tenantId, normalizedDomain);
      if (current.status !== "present" || current.version.document.mode !== "enforce") {
        throw new MtaStsInitialWrongModeError();
      }
      if (
        current.version.document.policyId !== expectedPolicyId ||
        current.version.revision !== expectedRevision
      ) {
        throw new MtaStsInitialStaleRevisionError();
      }
      if ((await policyIdFromBody(current.version.document.body)) !== expectedPolicyId) {
        throw new MtaStsInitialConsistencyError();
      }
      if (current.discovery !== "published" || current.publicationMarker.startsWith("removing:")) {
        throw new MtaStsInitialConcurrentTransitionError();
      }
      if (maxAge === current.version.document.maxAge) {
        return { view: viewFromCurrent(normalizedDomain, current), changed: false };
      }
      const document = await policyWithMaxAge(current.version.document, maxAge);
      const changedAt = now();
      if (Number.isNaN(changedAt.getTime())) throw new MtaStsInitialConsistencyError();
      const replacement: MtaStsPolicyCandidate = {
        tenantId,
        document,
        createdAt: changedAt.toISOString(),
        publishedAt: null,
      };
      const committed = await options.repository.refreshInitialWithCommittedVersion(
        current,
        replacement,
      );
      if (committed.status !== "refreshed") {
        throw new MtaStsInitialConcurrentTransitionError();
      }
      return {
        view: viewFromCommittedVersion(normalizedDomain, committed.version),
        changed: true,
      };
    },

    async confirmPublished(tenantId, domain, expectedPolicyId, expectedRevision) {
      const normalizedDomain = normalizeRequestedDomain(domain);
      const monitored = await findOwnedDomain(options.domains, tenantId, normalizedDomain);
      if (monitored.is_active !== 1) throw new MtaStsInitialInactiveDomainError();
      const current = await inspectOrThrow(options.repository, tenantId, normalizedDomain);
      if (
        current.status !== "present" ||
        (current.version.document.mode !== "testing" &&
          current.version.document.mode !== "enforce") ||
        current.publicationMarker.startsWith("removing:") ||
        current.version.document.policyId !== expectedPolicyId ||
        current.version.revision !== expectedRevision ||
        (await policyIdFromBody(current.version.document.body)) !== expectedPolicyId
      ) {
        throw new MtaStsInitialRefreshConflictError();
      }
      if (current.discovery === "published") {
        return {
          view: viewFromCurrent(normalizedDomain, current),
          confirmed: false,
        };
      }
      if (current.publicationMarker !== `pending:${expectedPolicyId}`) {
        throw new MtaStsInitialRefreshConflictError();
      }

      const records = await lookupLinkedDiscoveryRecords(
        options.createResolver(),
        normalizedDomain,
      );
      if (records.length !== 1 || parseDiscoveryPolicyId(records[0] ?? "") !== expectedPolicyId) {
        throw new MtaStsInitialDiscoveryMismatchError();
      }

      const confirmedAt = now();
      if (Number.isNaN(confirmedAt.getTime())) throw new MtaStsInitialConsistencyError();
      const publishedAt = confirmedAt.toISOString();
      if (
        (await options.repository.confirmInitialPublished(current, publishedAt)) !== "confirmed"
      ) {
        throw new MtaStsInitialRefreshConflictError();
      }
      const after = await inspectOrThrow(options.repository, tenantId, normalizedDomain);
      if (
        after.status !== "present" ||
        after.discovery !== "published" ||
        after.publicationMarker !== publishedAt ||
        after.version.revision !== expectedRevision ||
        after.version.publishedAt !== publishedAt ||
        after.version.document.policyId !== expectedPolicyId
      ) {
        throw new MtaStsInitialConsistencyError();
      }
      return {
        view: viewFromCurrent(normalizedDomain, after),
        confirmed: true,
      };
    },
  };
}

async function transitionPolicy(
  options: MtaStsInitialPreparationServiceOptions,
  tenantId: string,
  domain: string,
  expectedPolicyId: string,
  expectedRevision: number,
  expectedMode: MtaStsPolicyDocument["mode"],
  replacementMode: MtaStsPolicyDocument["mode"],
  now: () => Date,
): Promise<{ readonly view: MtaStsInitialPolicyView }> {
  const normalizedDomain = normalizeRequestedDomain(domain);
  const monitored = await findOwnedDomain(options.domains, tenantId, normalizedDomain);
  if (monitored.is_active !== 1) throw new MtaStsInitialInactiveDomainError();
  const current = await inspectOrThrow(options.repository, tenantId, normalizedDomain);
  if (current.status !== "present" || current.version.document.mode !== expectedMode) {
    throw new MtaStsInitialWrongModeError();
  }
  if (
    current.version.document.policyId !== expectedPolicyId ||
    current.version.revision !== expectedRevision
  ) {
    throw new MtaStsInitialStaleRevisionError();
  }
  if ((await policyIdFromBody(current.version.document.body)) !== expectedPolicyId) {
    throw new MtaStsInitialConsistencyError();
  }
  if (current.discovery !== "published" || current.publicationMarker.startsWith("removing:")) {
    throw new MtaStsInitialPublicationRequiredError();
  }

  const document = await generateInitialTestingPolicy(
    normalizedDomain,
    options.createResolver(),
    current.version.document.maxAge,
    replacementMode,
  );
  const transitionedAt = now();
  if (Number.isNaN(transitionedAt.getTime())) throw new MtaStsInitialConsistencyError();
  const replacement: MtaStsPolicyCandidate = {
    tenantId,
    document,
    createdAt: transitionedAt.toISOString(),
    publishedAt: null,
  };
  if ((await options.repository.refreshInitial(current, replacement)) !== "refreshed") {
    throw new MtaStsInitialStaleRevisionError();
  }
  const after = await inspectOrThrow(options.repository, tenantId, normalizedDomain);
  if (
    after.status !== "present" ||
    after.discovery !== "pending" ||
    !sameVersion(after.version, replacement)
  ) {
    throw new MtaStsInitialConsistencyError();
  }
  return { view: viewFromCurrent(normalizedDomain, after) };
}

async function lookupLinkedDiscoveryRecords(
  resolver: Resolver,
  domain: string,
): Promise<readonly string[]> {
  let owner = `_mta-sts.${domain}`;
  const visited = new Set<string>();
  for (let depth = 0; depth <= 8; depth += 1) {
    if (visited.has(owner)) throw new MtaStsInitialDiscoveryUnavailableError();
    visited.add(owner);

    let response;
    try {
      response = await resolver.query(owner, "TXT", { transport: "json" });
    } catch {
      throw new MtaStsInitialDiscoveryUnavailableError();
    }
    if (response.transport !== "json" || response.message.TC === true) {
      throw new MtaStsInitialDiscoveryUnavailableError();
    }
    if (response.message.Status === 3) return [];
    if (response.message.Status !== 0) throw new MtaStsInitialDiscoveryUnavailableError();
    const answers = response.message.Answer;
    if (!Array.isArray(answers)) return [];
    if (answers.some((answer) => !isDnsRecord(answer))) {
      throw new MtaStsInitialDiscoveryUnavailableError();
    }

    const owned = answers.filter((answer) => normalizeDiscoveryName(answer.name) === owner);
    const txt = owned.filter((answer) => answer.type === 16);
    const cnames = owned.filter((answer) => answer.type === 5);
    if (txt.length > 0) {
      if (cnames.length > 0) throw new MtaStsInitialDiscoveryUnavailableError();
      return txt.map(({ data }) => data).filter((record) => /^v=STSv1[\t ]*;/u.test(record));
    }
    if (cnames.length === 0) return [];
    if (cnames.length !== 1) throw new MtaStsInitialDiscoveryUnavailableError();
    const target = normalizeDiscoveryName(cnames[0]?.data ?? "");
    if (target === null) throw new MtaStsInitialDiscoveryUnavailableError();
    owner = target;
  }
  throw new MtaStsInitialDiscoveryUnavailableError();
}

function normalizeDiscoveryName(value: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  if (normalized === "" || normalized.length > 253) return null;
  const labels = normalized.split(".");
  if (
    labels.some(
      (label) =>
        label.length === 0 ||
        label.length > 63 ||
        !/^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/u.test(label),
    )
  ) {
    return null;
  }
  return normalized;
}

function trimTrailingHorizontalWhitespace(value: string): string {
  let end = value.length;
  while (end > 0 && (value.charCodeAt(end - 1) === 0x20 || value.charCodeAt(end - 1) === 0x09)) {
    end -= 1;
  }
  return value.slice(0, end);
}

function trimHorizontalWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value.charCodeAt(start) === 0x20 || value.charCodeAt(start) === 0x09)) {
    start += 1;
  }
  while (
    end > start &&
    (value.charCodeAt(end - 1) === 0x20 || value.charCodeAt(end - 1) === 0x09)
  ) {
    end -= 1;
  }
  return value.slice(start, end);
}

function parseDiscoveryPolicyId(record: string): string | null {
  const fields = record.split(";");
  if (trimTrailingHorizontalWhitespace(fields[0] ?? "") !== "v=STSv1") return null;
  let policyId: string | null = null;
  for (let index = 1; index < fields.length; index += 1) {
    const field = trimHorizontalWhitespace(fields[index] ?? "");
    if (field === "" && index === fields.length - 1) continue;
    const separator = field.indexOf("=");
    if (
      separator <= 0 ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/u.test(field.slice(0, separator)) ||
      !/^[\x21-\x3A\x3C\x3E-\x7E]+$/u.test(field.slice(separator + 1))
    ) {
      return null;
    }
    if (field.slice(0, separator) !== "id") continue;
    const value = field.slice(separator + 1);
    if (!/^[A-Za-z0-9]{1,32}$/u.test(value)) return null;
    if (policyId === null) policyId = value;
  }
  return policyId;
}

async function findOwnedDomain(
  domains: Pick<MonitoredDomainStore, "find">,
  tenantId: string,
  domain: string,
) {
  const monitored = await domains.find(tenantId, domain);
  if (monitored === null || monitored.tenant_id !== tenantId || monitored.domain !== domain) {
    throw new MtaStsInitialDomainNotFoundError();
  }
  return monitored;
}

async function inspectOrThrow(
  repository: MtaStsInitialPreparationRepository,
  tenantId: string,
  domain: string,
): Promise<Extract<MtaStsInitialRepositoryState, { readonly status: "absent" | "present" }>> {
  const state = await repository.inspectInitial(tenantId, domain);
  if (state.status === "corrupt") throw new MtaStsInitialConsistencyError();
  return state;
}

function viewFromCurrent(
  domain: string,
  current: Extract<MtaStsInitialRepositoryState, { readonly status: "present" }>,
): MtaStsInitialPolicyView {
  return viewFromVersion(domain, current.version, current.discovery);
}

function viewFromCommittedVersion(
  domain: string,
  version: MtaStsPolicyVersion,
): MtaStsInitialPolicyView {
  return viewFromVersion(domain, version, "pending");
}

function viewFromVersion(
  domain: string,
  version: MtaStsPolicyVersion,
  discovery: "pending" | "published",
): MtaStsInitialPolicyView {
  const { document } = version;
  return {
    state: "prepared",
    domain,
    discovery,
    policy: {
      id: document.policyId,
      mode: document.mode,
      mx: document.mxPatterns,
      maxAge: document.maxAge,
      body: document.body,
      createdAt: version.createdAt,
      publishedAt: version.publishedAt,
      revision: version.revision,
    },
  };
}

async function generateInitialTestingPolicy(
  domain: string,
  resolver: Resolver,
  maxAge = INITIAL_MTA_STS_MAX_AGE_SECONDS,
  mode: MtaStsPolicyDocument["mode"] = "testing",
): Promise<MtaStsPolicyDocument> {
  const response = await resolver.query(domain, "MX", { transport: "json" });
  if (response.transport !== "json") {
    throw new MtaStsInitialMxUnavailableError();
  }
  if (response.message.TC === true) {
    throw new MtaStsInitialMxUnavailableError();
  }
  if (response.message.Status !== 0) {
    if (response.message.Status === 2) {
      throw new MtaStsInitialMxUnavailableError();
    }
    throw new MtaStsInitialMxValidationError();
  }

  const answers = response.message.Answer;
  if (!Array.isArray(answers)) throw new MtaStsInitialMxValidationError();
  const mxByName = new Map<string, number>();
  for (const answer of answers) {
    if (!isDnsRecord(answer)) throw new MtaStsInitialMxValidationError();
    if (answer.type !== 15) continue;
    if (
      typeof answer.name !== "string" ||
      normalizeDnsName(answer.name) !== domain ||
      typeof answer.data !== "string"
    ) {
      throw new MtaStsInitialMxValidationError();
    }
    const parsed = parseMxRecord(answer.data);
    if (parsed === null || !validMxHost(parsed.host)) {
      throw new MtaStsInitialMxValidationError();
    }
    const existingPreference = mxByName.get(parsed.host);
    if (existingPreference === undefined || parsed.preference < existingPreference) {
      mxByName.set(parsed.host, parsed.preference);
    }
  }
  if (mxByName.size === 0) throw new MtaStsInitialMxValidationError();

  const sortedMxNames = [...mxByName.entries()]
    .sort(
      ([leftHost, leftPreference], [rightHost, rightPreference]) =>
        leftPreference - rightPreference || leftHost.localeCompare(rightHost),
    )
    .map(([host]) => host);

  const bodyWithoutId = {
    domain,
    mode,
    mxPatterns: sortedMxNames,
    maxAge,
  };
  const body = serializeInitialPolicy(bodyWithoutId);
  const policyId = await policyIdFromBody(body);
  return {
    ...bodyWithoutId,
    policyId,
    body,
  };
}

async function policyWithMaxAge(
  current: MtaStsPolicyDocument,
  maxAge: number,
): Promise<MtaStsPolicyDocument> {
  const { domain: currentDomain, mode, mxPatterns } = current;
  const withoutId = {
    domain: currentDomain,
    mode,
    mxPatterns,
    maxAge,
  };
  const body = serializeInitialPolicy(withoutId);
  return { ...withoutId, policyId: await policyIdFromBody(body), body };
}

function assertValidMaxAge(maxAge: number): void {
  if (!Number.isSafeInteger(maxAge) || maxAge < 300 || maxAge > 31_557_600) {
    throw new MtaStsInitialInvalidMaxAgeError();
  }
}

function isDnsRecord(value: unknown): value is DohJsonRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { name?: unknown }).name === "string" &&
    typeof (value as { type?: unknown }).type === "number" &&
    Number.isSafeInteger((value as { type: number }).type) &&
    typeof (value as { TTL?: unknown }).TTL === "number" &&
    Number.isSafeInteger((value as { TTL: number }).TTL) &&
    (value as { TTL: number }).TTL >= 0 &&
    typeof (value as { data?: unknown }).data === "string"
  );
}

function serializeInitialPolicy(policy: Omit<MtaStsPolicyDocument, "body" | "policyId">): string {
  return [
    "version: STSv1",
    `mode: ${policy.mode}`,
    ...policy.mxPatterns.map((host) => `mx: ${host}`),
    `max_age: ${String(policy.maxAge)}`,
    "",
  ].join("\r\n");
}

export async function policyIdFromBody(body: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)),
  );
  return [...digest.subarray(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeRequestedDomain(domain: string): string {
  const normalized = normalizeMonitoredDomain(domain);
  if (normalized === null) throw new MtaStsInitialDomainNotFoundError();
  return normalized;
}

function normalizeDnsName(value: string): string | null {
  const normalized = value.toLowerCase().replace(/\.$/u, "");
  return normalizeMonitoredDomain(normalized);
}

function validMxHost(value: string): boolean {
  return (
    value !== "." &&
    value.length >= 1 &&
    value.length <= 253 &&
    value
      .split(".")
      .every(
        (label) =>
          label.length >= 1 &&
          label.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
      )
  );
}

function sameVersion(left: MtaStsPolicyCandidate, right: MtaStsPolicyCandidate): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.createdAt === right.createdAt &&
    left.publishedAt === right.publishedAt &&
    left.document.domain === right.document.domain &&
    left.document.policyId === right.document.policyId &&
    left.document.mode === right.document.mode &&
    left.document.maxAge === right.document.maxAge &&
    left.document.body === right.document.body &&
    left.document.mxPatterns.length === right.document.mxPatterns.length &&
    left.document.mxPatterns.every((host, index) => host === right.document.mxPatterns[index])
  );
}
