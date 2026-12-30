import { walkDmarcTree } from "../assessment/checks/dmarc/discovery";
import { lookupTxt } from "../assessment/checks/dmarc/dns";
import { assessExternalDestinations } from "../assessment/checks/dmarc/external-destinations";
import { type ParsedSpfRecord, parseSpfRecord } from "../assessment/checks/spf/parser";
import { prepareTenantScoped, type TenantDatabase } from "../data/tenant";
import {
  discoveryCandidates,
  isPlainText,
  parseDiscoveryPolicyId,
  parseMtaStsPolicy,
} from "../mta-sts/incumbent-policy";
import { readBoundedResponseText } from "../shared/bounded-response";
import { defaultFetch } from "../shared/fetcher";
import { guardedPublicHttpsFetch } from "../shared/outbound-url";
import type { Resolver } from "../shared/resolver";

export type DependencyKind =
  "spf-include" | "spf-redirect" | "mta-sts-policy" | "dmarc-authorization";
export type DependencyStatus = "healthy" | "hard-failure" | "transient-unreachable";

export interface DependencyState {
  readonly policyDomain: string;
  readonly kind: DependencyKind;
  readonly dependency: string;
  readonly status: DependencyStatus;
  readonly detail: string;
  readonly checkedAt: string;
  readonly stateChangedAt: string;
  readonly previousStatus: DependencyStatus | null;
}

export interface DependencyStateStore {
  replace(
    tenantId: string,
    policyDomain: string,
    states: readonly Omit<DependencyState, "stateChangedAt" | "previousStatus">[],
  ): Promise<void>;
  list(tenantId: string, policyDomain: string): Promise<readonly DependencyState[]>;
  listTransitionFailures(
    tenantId: string,
    policyDomain: string,
  ): Promise<readonly DependencyState[]>;
}

export interface DependencyMonitor {
  check(tenantId: string, policyDomain: string): Promise<readonly DependencyState[]>;
}

const MAX_SPF_TARGETS = 16;
const MAX_SPF_DEPTH = 8;
const MAX_DELETE_PAIRS_PER_QUERY = 40;
const MTA_STS_FETCH_TIMEOUT_MS = 10_000;
const MTA_STS_MAX_POLICY_BYTES = 64 * 1024;

export function createDependencyMonitor(options: {
  readonly resolver: Resolver;
  readonly states: DependencyStateStore;
  readonly now?: () => Date;
  readonly fetch?: typeof fetch;
}): DependencyMonitor {
  const now = options.now ?? (() => new Date());
  const fetcher = options.fetch ?? defaultFetch;
  return {
    async check(tenantId, policyDomain) {
      const checkedAt = now().toISOString();
      const normalizedDomain = requiredDomain(policyDomain);
      const first = await collect(normalizedDomain, options.resolver, fetcher, checkedAt);
      // Only transport uncertainty is retried, bypassing any response cache. An absent/malformed
      // DNS record or a 4xx policy response is a conclusive dependency failure and must not be
      // relabelled as transient.
      const needsRetry =
        first.spfRootTransient ||
        first.states.some((state) => state.status === "transient-unreachable");
      const retry = needsRetry
        ? await collect(normalizedDomain, freshResolver(options.resolver), fetcher, checkedAt)
        : null;
      let finalStates = retry === null ? first.states : resolveRetry(first.states, retry.states);
      const spfStillTransient = retry === null ? first.spfRootTransient : retry.spfRootTransient;
      if (spfStillTransient) {
        const previous = await options.states.list(tenantId, normalizedDomain);
        const preservedSpf = previous
          .filter((item) => item.kind === "spf-include" || item.kind === "spf-redirect")
          .map(({ stateChangedAt: _s, previousStatus: _p, ...rest }) => rest);
        const retainedKeys = new Set(
          finalStates.map((item) => `${item.kind}\u0000${item.dependency}`),
        );
        finalStates = [
          ...finalStates,
          ...preservedSpf.filter(
            (item) => !retainedKeys.has(`${item.kind}\u0000${item.dependency}`),
          ),
        ];
      } else if (retry !== null && first.spfRootTransient) {
        const retainedKeys = new Set(
          finalStates.map((item) => `${item.kind}\u0000${item.dependency}`),
        );
        const recoveredSpf = retry.states.filter(
          (item) =>
            (item.kind === "spf-include" || item.kind === "spf-redirect") &&
            !retainedKeys.has(`${item.kind}\u0000${item.dependency}`),
        );
        finalStates = [...recoveredSpf, ...finalStates];
      }
      await options.states.replace(tenantId, normalizedDomain, finalStates);
      return options.states.list(tenantId, normalizedDomain);
    },
  };
}

export function createD1DependencyStateStore(database: TenantDatabase): DependencyStateStore {
  return {
    async replace(tenantId, policyDomain, states) {
      const normalizedDomain = requiredDomain(policyDomain);
      if (states.some((state) => state.policyDomain !== normalizedDomain)) {
        throw new Error("dependency state belongs to a different policy domain");
      }
      const upserts = states.map((state) =>
        prepareTenantScoped(
          database,
          tenantId,
          `INSERT INTO dependency_state (
             tenant_id, policy_domain, dependency_kind, dependency, status,
             previous_status, detail, checked_at, state_changed_at
           ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)
           ON CONFLICT (tenant_id, policy_domain, dependency_kind, dependency) DO UPDATE SET
             previous_status = CASE WHEN dependency_state.status <> excluded.status
               THEN dependency_state.status ELSE dependency_state.previous_status END,
             status = excluded.status,
             detail = excluded.detail,
             checked_at = excluded.checked_at,
             state_changed_at = CASE WHEN dependency_state.status <> excluded.status
               THEN excluded.checked_at ELSE dependency_state.state_changed_at END`,
          [
            state.policyDomain,
            state.kind,
            state.dependency,
            state.status,
            state.detail,
            state.checkedAt,
            state.checkedAt,
          ],
        ),
      );
      const deleteStatements = [];
      if (states.length === 0) {
        deleteStatements.push(
          prepareTenantScoped(
            database,
            tenantId,
            `DELETE FROM dependency_state
              WHERE tenant_id = ? AND policy_domain = ?`,
            [normalizedDomain],
          ),
        );
      } else if (states.length <= MAX_DELETE_PAIRS_PER_QUERY) {
        const retained = states.flatMap((state) => [state.kind, state.dependency]);
        deleteStatements.push(
          prepareTenantScoped(
            database,
            tenantId,
            `DELETE FROM dependency_state
              WHERE tenant_id = ? AND policy_domain = ? AND (dependency_kind, dependency) NOT IN (${states
                .map(() => "(?, ?)")
                .join(", ")})`,
            [normalizedDomain, ...retained],
          ),
        );
      } else {
        const existingResult = await prepareTenantScoped(
          database,
          tenantId,
          `SELECT dependency_kind, dependency
             FROM dependency_state
            WHERE tenant_id = ? AND policy_domain = ?`,
          [normalizedDomain],
        ).all();
        const retainedKeys = new Set(
          states.map((state) => `${state.kind}\u0000${state.dependency}`),
        );
        const stalePairs = (
          existingResult.results as Array<{
            readonly dependency_kind: DependencyKind;
            readonly dependency: string;
          }>
        ).filter((row) => !retainedKeys.has(`${row.dependency_kind}\u0000${row.dependency}`));
        for (let offset = 0; offset < stalePairs.length; offset += MAX_DELETE_PAIRS_PER_QUERY) {
          const chunk = stalePairs.slice(offset, offset + MAX_DELETE_PAIRS_PER_QUERY);
          deleteStatements.push(
            prepareTenantScoped(
              database,
              tenantId,
              `DELETE FROM dependency_state
                WHERE tenant_id = ? AND policy_domain = ? AND (dependency_kind, dependency) IN (${chunk
                  .map(() => "(?, ?)")
                  .join(", ")})`,
              [
                normalizedDomain,
                ...chunk.flatMap((pair) => [pair.dependency_kind, pair.dependency]),
              ],
            ),
          );
        }
      }
      const statements = [...upserts, ...deleteStatements];
      if (database.batch !== undefined) {
        await database.batch(statements);
      } else {
        for (const statement of statements) await statement.run();
      }
    },
    async list(tenantId, policyDomain) {
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT policy_domain, dependency_kind, dependency, status, detail, checked_at,
                state_changed_at, previous_status
           FROM dependency_state
          WHERE tenant_id = ? AND policy_domain = ?
          ORDER BY dependency_kind, dependency`,
        [requiredDomain(policyDomain)],
      ).all();
      return Object.freeze((result.results as DependencyStateRow[]).map(stateFromRow));
    },
    async listTransitionFailures(tenantId, policyDomain) {
      const states = await this.list(tenantId, policyDomain);
      return Object.freeze(
        states.filter(
          (state) =>
            state.status !== "healthy" &&
            state.previousStatus !== null &&
            state.previousStatus !== state.status,
        ),
      );
    },
  };
}

interface DependencyStateRow {
  readonly policy_domain: string;
  readonly dependency_kind: DependencyKind;
  readonly dependency: string;
  readonly status: DependencyStatus;
  readonly detail: string;
  readonly checked_at: string;
  readonly state_changed_at: string;
  readonly previous_status: DependencyStatus | null;
}

async function collect(
  domain: string,
  resolver: Resolver,
  fetcher: typeof fetch,
  checkedAt: string,
): Promise<{
  readonly states: Omit<DependencyState, "stateChangedAt" | "previousStatus">[];
  readonly spfRootTransient: boolean;
}> {
  const policyDomain = requiredDomain(domain);
  const spf = await spfDependencies(policyDomain, resolver, checkedAt);
  const states = [...spf.states];
  const mta = await mtaStsDependency(policyDomain, resolver, fetcher, checkedAt);
  if (mta !== null) states.push(mta);
  states.push(...(await authorizationDependencies(policyDomain, resolver, checkedAt)));
  return {
    states: states.map((state) => ({ ...state, policyDomain })),
    spfRootTransient: spf.rootTransient,
  };
}

async function spfDependencies(domain: string, resolver: Resolver, checkedAt: string) {
  const results: Omit<DependencyState, "stateChangedAt" | "previousStatus">[] = [];
  const seen = new Set<string>();
  async function visit(name: string, depth: number, kind: DependencyKind): Promise<void> {
    if (depth > MAX_SPF_DEPTH || results.length >= MAX_SPF_TARGETS || seen.has(name)) return;
    seen.add(name);
    const loaded = await singleSpfRecord(name, resolver);
    const state = dependency(name, kind, loaded.status, loaded.detail, checkedAt);
    results.push(state);
    if (loaded.record === null) return;
    const targets = spfChildrenFromRecord(loaded.record);
    for (const target of targets) await visit(target.name, depth + 1, target.kind);
  }
  const root = await singleSpfRecord(domain, resolver);
  if (root.status === "transient-unreachable") {
    return { states: results, rootTransient: true };
  }
  if (root.record !== null) {
    for (const target of spfChildrenFromRecord(root.record)) {
      await visit(target.name, 1, target.kind);
    }
  }
  return { states: results, rootTransient: false };
}

function spfChildrenFromRecord(record: ParsedSpfRecord): readonly {
  readonly name: string;
  readonly kind: "spf-include" | "spf-redirect";
}[] {
  const values = [
    ...record.mechanisms
      .filter((item) => item.kind === "include")
      .map((item) => ({ name: item.domainSpec, kind: "spf-include" as const })),
    ...record.modifiers
      .filter((item) => item.name === "redirect")
      .map((item) => ({ name: item.value, kind: "spf-redirect" as const })),
  ];
  return values.flatMap((item) =>
    item.name === undefined || item.name.includes("%")
      ? []
      : [{ name: item.name, kind: item.kind }],
  );
}

async function singleSpfRecord(
  name: string,
  resolver: Resolver,
): Promise<{
  status: DependencyStatus;
  detail: string;
  record: ParsedSpfRecord | null;
}> {
  try {
    const lookup = await lookupTxt(resolver, name);
    const records = lookup.records.filter((value) => /^v=spf1(?:\s|$)/iu.test(value));
    if (records.length === 0)
      return {
        status: "hard-failure",
        detail: "No SPF record was published at the referenced target.",
        record: null,
      };
    if (records.length !== 1)
      return {
        status: "hard-failure",
        detail: "The referenced target published multiple SPF records.",
        record: null,
      };
    const source = records[0];
    if (source === undefined) throw new Error("SPF record selection failed");
    const parsed = parseSpfRecord(source);
    return parsed.ok
      ? {
          status: "healthy",
          detail: "The referenced SPF record was resolved.",
          record: parsed.record,
        }
      : {
          status: "hard-failure",
          detail: "The referenced SPF record is malformed.",
          record: null,
        };
  } catch {
    return {
      status: "transient-unreachable",
      detail: "DNS resolution was temporarily unavailable.",
      record: null,
    };
  }
}

async function mtaStsDependency(
  domain: string,
  resolver: Resolver,
  fetcher: typeof fetch,
  checkedAt: string,
) {
  try {
    const discovery = await lookupTxt(resolver, `_mta-sts.${domain}`);
    const records = discoveryCandidates(discovery.records);
    if (records.length !== 1 || parseDiscoveryPolicyId(records[0] ?? "") === null) return null;
    const host = `mta-sts.${domain}`;
    const unreachable = dependency(
      host,
      "mta-sts-policy",
      "transient-unreachable",
      "The MTA-STS policy endpoint was temporarily unreachable.",
      checkedAt,
    );
    try {
      const fetched = await guardedPublicHttpsFetch(`https://${host}/.well-known/mta-sts.txt`, {
        fetcher,
        resolver,
        headers: { Accept: "text/plain" },
        timeoutMs: MTA_STS_FETCH_TIMEOUT_MS,
      });
      if (!fetched.ok) return unreachable;
      const { response } = fetched;
      if (response.status >= 200 && response.status < 300) {
        const body = await readBoundedResponseText(
          response,
          MTA_STS_MAX_POLICY_BYTES,
          "MTA-STS policy response exceeded its size ceiling.",
        );
        if (
          !isPlainText(response.headers.get("content-type")) ||
          parseMtaStsPolicy(body) === null
        ) {
          return dependency(
            host,
            "mta-sts-policy",
            "hard-failure",
            "The MTA-STS policy endpoint returned an invalid content type or policy body.",
            checkedAt,
          );
        }
        return dependency(
          host,
          "mta-sts-policy",
          "healthy",
          "The MTA-STS policy endpoint responded with a valid STSv1 policy.",
          checkedAt,
        );
      }
      return dependency(
        host,
        "mta-sts-policy",
        response.status >= 500 || response.status === 429
          ? "transient-unreachable"
          : "hard-failure",
        `The MTA-STS policy endpoint returned HTTP ${String(response.status)}.`,
        checkedAt,
      );
    } catch {
      return unreachable;
    }
  } catch {
    return dependency(
      `mta-sts.${domain}`,
      "mta-sts-policy",
      "transient-unreachable",
      "MTA-STS discovery DNS was temporarily unavailable.",
      checkedAt,
    );
  }
}

async function authorizationDependencies(domain: string, resolver: Resolver, checkedAt: string) {
  try {
    const discovery = await walkDmarcTree(domain, resolver);
    if (!discovery.conclusive || discovery.policyDomain === null || discovery.policyRecord === null)
      return [];
    const assessment = await assessExternalDestinations(
      discovery.policyDomain,
      discovery.organisationalDomain,
      discovery.policyRecord,
      resolver,
    );
    return assessment.destinations
      .filter((item) => item.authorizationName !== null)
      .slice(0, 16)
      .map((item) =>
        dependency(
          item.authorizationName as string,
          "dmarc-authorization",
          item.status === "authorized"
            ? "healthy"
            : item.status === "unauthorized"
              ? "hard-failure"
              : "transient-unreachable",
          item.detail ??
            (item.status === "authorized"
              ? "The required authorization record is present."
              : "The required authorization record is unavailable."),
          checkedAt,
        ),
      );
  } catch {
    return [] as Omit<DependencyState, "stateChangedAt" | "previousStatus">[];
  }
}

function freshResolver(resolver: Resolver): Resolver {
  if ("queryFresh" in resolver && typeof resolver.queryFresh === "function") {
    const queryFresh = resolver.queryFresh.bind(resolver) as Resolver["query"];
    return { query: (name, type, opts) => queryFresh(name, type, opts) };
  }
  return resolver;
}

function dependency(
  dependency: string,
  kind: DependencyKind,
  status: DependencyStatus,
  detail: string,
  checkedAt: string,
) {
  return { policyDomain: "", kind, dependency, status, detail, checkedAt };
}
function resolveRetry(
  states: readonly Omit<DependencyState, "stateChangedAt" | "previousStatus">[],
  replacements: readonly Omit<DependencyState, "stateChangedAt" | "previousStatus">[],
) {
  const byKey = new Map(replacements.map((item) => [`${item.kind}\u0000${item.dependency}`, item]));
  return states.flatMap((item) => {
    if (item.status !== "transient-unreachable") return [item];
    const replacement = byKey.get(`${item.kind}\u0000${item.dependency}`);
    return replacement === undefined ? [] : [replacement];
  });
}
function stateFromRow(row: DependencyStateRow): DependencyState {
  return Object.freeze({
    policyDomain: row.policy_domain,
    kind: row.dependency_kind,
    dependency: row.dependency,
    status: row.status,
    detail: row.detail,
    checkedAt: row.checked_at,
    stateChangedAt: row.state_changed_at,
    previousStatus: row.previous_status,
  });
}
function requiredDomain(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(normalized))
    throw new Error("dependency policy domain is invalid");
  return normalized;
}
