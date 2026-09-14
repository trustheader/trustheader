import { parseMxRecord } from "../assessment/checks/mx/dns";
import type { MonitoredDomainStore } from "../data/domains";
import { normalizeMonitoredDomain } from "../domains/records";
import type { DohJsonRecord, Resolver } from "../shared/resolver";
import type { MtaStsPolicyDocument } from "../shared/types";
import type { MtaStsPolicyVersion } from "./publication";

export const INITIAL_MTA_STS_MAX_AGE_SECONDS = 86_400;
export const INITIAL_MTA_STS_CONFIRMATION = "prepare-testing-policy";

export type MtaStsInitialRepositoryState =
  | { readonly status: "absent" }
  | {
      readonly status: "present";
      readonly version: MtaStsPolicyVersion;
      readonly discovery: "pending" | "published";
      readonly publicationMarker: string;
    }
  | {
      readonly status: "corrupt";
      readonly reason: "current" | "history" | "orphan" | "conflict";
    };

export interface MtaStsInitialPreparationRepository {
  inspectInitial(tenantId: string, domain: string): Promise<MtaStsInitialRepositoryState>;
  createInitial(version: MtaStsPolicyVersion): Promise<"created" | "already-present">;
  refreshInitial(
    expected: Extract<MtaStsInitialRepositoryState, { readonly status: "present" }>,
    replacement: MtaStsPolicyVersion,
  ): Promise<"refreshed" | "conflict">;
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

export interface MtaStsInitialPreparationService {
  load(tenantId: string, domain: string): Promise<MtaStsInitialPolicyView>;
  prepare(tenantId: string, domain: string): Promise<MtaStsInitialPreparationResult>;
  refresh(
    tenantId: string,
    domain: string,
    expectedPolicyId: string,
    maxAge: number,
  ): Promise<MtaStsInitialRefreshResult>;
}

export interface MtaStsInitialPreparationServiceOptions {
  readonly repository: MtaStsInitialPreparationRepository;
  readonly domains: Pick<MonitoredDomainStore, "find">;
  readonly createResolver: () => Resolver;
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

export function createMtaStsInitialPreparationService(
  options: MtaStsInitialPreparationServiceOptions,
): MtaStsInitialPreparationService {
  const now = options.now ?? (() => new Date());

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
        return { view: viewFromCurrent(normalizedDomain, current), created: false };
      }

      const document = await generateInitialTestingPolicy(
        normalizedDomain,
        options.createResolver(),
      );
      const createdAt = now();
      if (Number.isNaN(createdAt.getTime())) {
        throw new MtaStsInitialConsistencyError();
      }
      const version: MtaStsPolicyVersion = {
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

    async refresh(tenantId, domain, expectedPolicyId, maxAge) {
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
        return { view: viewFromCurrent(normalizedDomain, current), refreshed: false };
      }
      if (document.policyId === expectedPolicyId) {
        throw new MtaStsInitialRefreshConflictError();
      }
      const refreshedAt = now();
      if (Number.isNaN(refreshedAt.getTime())) throw new MtaStsInitialConsistencyError();
      const replacement: MtaStsPolicyVersion = {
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
      return { view: viewFromCurrent(normalizedDomain, after), refreshed: true };
    },
  };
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
  const { document } = current.version;
  return {
    state: "prepared",
    domain,
    discovery: current.discovery,
    policy: {
      id: document.policyId,
      mode: document.mode,
      mx: document.mxPatterns,
      maxAge: document.maxAge,
      body: document.body,
      createdAt: current.version.createdAt,
      publishedAt: current.version.publishedAt,
    },
  };
}

async function generateInitialTestingPolicy(
  domain: string,
  resolver: Resolver,
  maxAge = INITIAL_MTA_STS_MAX_AGE_SECONDS,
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
    mode: "testing" as const,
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

function sameVersion(left: MtaStsPolicyVersion, right: MtaStsPolicyVersion): boolean {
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
