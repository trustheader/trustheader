import {
  DKIM_SELECTOR_CATALOGUE,
  expandDkimSelectorCatalogue,
} from "../assessment/checks/dkim/selector-sweep";
import { readTxtAnswer } from "../assessment/checks/txt";
import { resolveBeforeAbort } from "../shared/abort";
import type { Resolver } from "../shared/resolver";

export type SnapshotTrigger = "onboarding" | "scheduled" | "on-demand";
export type SnapshotRecordState = "present" | "absent" | "unresolved";
export type SnapshotRecordKind =
  "dmarc" | "spf" | "dkim" | "mx" | "mta-sts" | "tls-rpt" | "external-authorization";

export interface DomainDnsSnapshotRecord {
  readonly recordKind: SnapshotRecordKind;
  readonly lookupName: string;
  readonly recordType: "TXT" | "MX" | "CNAME";
  readonly selectorKey: string;
  readonly answerIndex: number;
  readonly state: SnapshotRecordState;
  /** Literal DNS content for TXT. Quotes in the value are published characters. */
  readonly value: string | null;
  readonly preference: number | null;
  readonly errorCode: string | null;
}

export interface DomainDnsSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly domain: string;
  readonly observedAt: string;
  readonly trigger: SnapshotTrigger;
  readonly records: readonly DomainDnsSnapshotRecord[];
}

export interface CaptureDomainDnsSnapshotOptions {
  readonly tenantId: string;
  readonly domain: string;
  readonly trigger: SnapshotTrigger;
  readonly observedAt?: string;
  readonly resolver: Resolver;
  readonly reportingDomain: string;
  readonly dkimSelectors?: readonly string[];
  readonly externalAuthorizationNames?: readonly string[];
  readonly id?: string;
  readonly signal?: AbortSignal;
}

const MAX_DKIM_SELECTORS = 128;
const MAX_EXTERNAL_AUTHORIZATION_NAMES = 128;
const SNAPSHOT_LOOKUP_WINDOW = 4;

/**
 * Captures one immutable, bounded DNS observation. DNS is deliberately
 * queried in small windows: the shared resolver owns the connection pool, and
 * submitting the complete record set at once would compete with the rest of
 * an assessment for every available outbound connection.
 */
export async function captureDomainDnsSnapshot(
  options: CaptureDomainDnsSnapshotOptions,
): Promise<DomainDnsSnapshot> {
  options.signal?.throwIfAborted();
  const domain = normalizedDomain(options.domain);
  normalizedDomain(options.reportingDomain);
  const observedAt = options.observedAt ?? new Date().toISOString();
  const lookups: SnapshotLookup[] = [
    {
      recordKind: "dmarc",
      lookupName: `_dmarc.${domain}`,
      recordType: "TXT",
      selectorKey: "",
    },
    {
      recordKind: "spf",
      lookupName: domain,
      recordType: "TXT",
      selectorKey: "",
    },
    { recordKind: "mx", lookupName: domain, recordType: "MX", selectorKey: "" },
    {
      recordKind: "mta-sts",
      lookupName: `_mta-sts.${domain}`,
      recordType: "TXT",
      selectorKey: "",
    },
    {
      recordKind: "tls-rpt",
      lookupName: `_smtp._tls.${domain}`,
      recordType: "TXT",
      selectorKey: "",
    },
  ];

  const externalAuthorizationNames = new Set<string>();
  for (const candidate of options.externalAuthorizationNames ?? []) {
    const lookupName = normalizedDomain(candidate);
    if (externalAuthorizationNames.has(lookupName)) continue;
    externalAuthorizationNames.add(lookupName);
    lookups.push({
      recordKind: "external-authorization",
      lookupName,
      recordType: "TXT",
      selectorKey: "",
    });
    if (externalAuthorizationNames.size === MAX_EXTERNAL_AUTHORIZATION_NAMES) {
      break;
    }
  }

  for (const selector of dkimSelectors(
    options.dkimSelectors,
    domain,
    observedAt,
    options.trigger === "scheduled",
  )) {
    lookups.push({
      recordKind: "dkim",
      lookupName: `${selector}._domainkey.${domain}`,
      recordType: "TXT",
      selectorKey: selector,
    });
    lookups.push({
      recordKind: "dkim",
      lookupName: `${selector}._domainkey.${domain}`,
      recordType: "CNAME",
      selectorKey: selector,
    });
  }

  const records = await resolveBeforeAbort(
    () => captureLookups(options.resolver, lookups, options.signal),
    options.signal,
  );
  options.signal?.throwIfAborted();

  return Object.freeze({
    id: options.id ?? crypto.randomUUID(),
    tenantId: requiredText(options.tenantId, "tenant id"),
    domain,
    observedAt,
    trigger: options.trigger,
    records: Object.freeze(records),
  });
}

async function captureLookups(
  resolver: Resolver,
  lookups: readonly SnapshotLookup[],
  signal?: AbortSignal,
): Promise<DomainDnsSnapshotRecord[]> {
  const captured = Array.from(
    { length: lookups.length },
    (): readonly DomainDnsSnapshotRecord[] => [],
  );
  let nextIndex = 0;
  async function worker(): Promise<void> {
    while (nextIndex < lookups.length) {
      signal?.throwIfAborted();
      const index = nextIndex;
      nextIndex += 1;
      const lookup = lookups[index];
      if (lookup !== undefined) {
        captured[index] = await captureLookup(resolver, lookup);
      }
    }
  }
  const workers = Array.from({ length: Math.min(SNAPSHOT_LOOKUP_WINDOW, lookups.length) }, () =>
    worker(),
  );
  await Promise.all(workers);
  return captured.flat();
}

interface SnapshotLookup {
  readonly recordKind: SnapshotRecordKind;
  readonly lookupName: string;
  readonly recordType: "TXT" | "MX" | "CNAME";
  readonly selectorKey: string;
}

async function captureLookup(
  resolver: Resolver,
  lookup: SnapshotLookup,
): Promise<readonly DomainDnsSnapshotRecord[]> {
  try {
    const response = await resolver.query(lookup.lookupName, lookup.recordType);
    if (lookup.recordType === "TXT") {
      try {
        const { records } = readTxtAnswer(response);
        if (records.length === 0) return [absent(lookup)];
        return records.map((value, answerIndex) =>
          Object.freeze({
            ...lookup,
            answerIndex,
            state: "present" as const,
            value,
            preference: null,
            errorCode: null,
          }),
        );
      } catch {
        return [unresolved(lookup, "inconclusive-response")];
      }
    }
    if (response.transport !== "json") return [unresolved(lookup, "inconclusive-response")];
    if (response.message.Status === 3) return [absent(lookup)];
    if (response.message.Status !== 0) return [unresolved(lookup, "inconclusive-response")];
    const typeCode = lookup.recordType === "MX" ? 15 : 5;
    const answers = (response.message.Answer ?? []).filter((answer) => answer.type === typeCode);
    if (answers.length === 0) return [absent(lookup)];
    return answers.map((answer, answerIndex) => {
      const preference = lookup.recordType === "MX" ? mxPreference(answer.data) : null;
      return Object.freeze({
        ...lookup,
        answerIndex,
        state: "present" as const,
        value: answer.data,
        preference,
        errorCode: null,
      });
    });
  } catch {
    return [unresolved(lookup, "dns-error")];
  }
}

function absent(lookup: SnapshotLookup): DomainDnsSnapshotRecord {
  return Object.freeze({
    ...lookup,
    answerIndex: 0,
    state: "absent",
    value: null,
    preference: null,
    errorCode: null,
  });
}

function unresolved(
  lookup: SnapshotLookup,
  errorCode: "dns-error" | "inconclusive-response",
): DomainDnsSnapshotRecord {
  return Object.freeze({
    ...lookup,
    answerIndex: 0,
    state: "unresolved",
    value: null,
    preference: null,
    errorCode,
  });
}

function dkimSelectors(
  supplied: readonly string[] | undefined,
  domain: string,
  observedAt: string,
  includeRotations: boolean,
): readonly string[] {
  const candidates = includeRotations
    ? expandDkimSelectorCatalogue(DKIM_SELECTOR_CATALOGUE, Date.parse(observedAt)).map(
        (candidate) => candidate.selector,
      )
    : DKIM_SELECTOR_CATALOGUE.staticSelectors.map((entry) => entry.selector);
  const selectors = [...(supplied ?? []), ...candidates];
  const seen = new Set<string>();
  const bounded: string[] = [];
  for (const candidate of selectors) {
    const selector = normalizeDkimSelector(candidate, domain);
    if (selector === null || seen.has(selector)) continue;
    seen.add(selector);
    bounded.push(selector);
    if (bounded.length === MAX_DKIM_SELECTORS) break;
  }
  return bounded;
}

/** Return a selector only if it can form a DNS lookup under the monitored domain. */
export function normalizeDkimSelector(value: unknown, domain: string): string | null {
  if (typeof value !== "string") return null;
  const selector = value.trim().toLowerCase();
  return `${selector}._domainkey.${domain}`.length <= 253 &&
    selector.split(".").every((label) => /^[a-z0-9_-]{1,63}$/u.test(label))
    ? selector
    : null;
}

function mxPreference(value: string): number | null {
  const match = /^(\d+)\s+/u.exec(value.trim());
  if (match?.[1] === undefined) return null;
  const preference = Number(match[1]);
  return Number.isSafeInteger(preference) ? preference : null;
}

function normalizedDomain(value: string): string {
  const normalized = requiredText(value, "domain").replace(/\.$/u, "").toLowerCase();
  if (normalized.length > 253 || normalized.includes("..") || /\s/u.test(normalized)) {
    throw new Error("Snapshot domain is invalid.");
  }
  return normalized;
}

function requiredText(value: string, name: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error(`Snapshot ${name} is invalid.`);
  return normalized;
}
