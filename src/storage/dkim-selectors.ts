import { parseDkimRecord } from "../assessment/checks/dkim/record";
import { prepareTenantScoped, type TenantDatabase } from "../data/tenant";
import type { DomainDnsSnapshot, DomainDnsSnapshotRecord } from "../domains/snapshot";
import type { ReportInclusionOrigin } from "../shared/types";

// Leave room in the snapshot's bounded probe list for report and catalogue selectors.
const MAX_MONITORED_DKIM_SELECTORS = 32;

/** The durable operator registrations, separate from immutable DNS observations. */
export interface MonitoredDkimSelectorStore {
  list(tenantId: string, domain: string): Promise<readonly string[]>;
  add(
    tenantId: string,
    domain: string,
    selector: string,
    at: string,
  ): Promise<"added" | "report-observed" | "unavailable">;
  remove(tenantId: string, domain: string, selector: string): Promise<void>;
}

export function createD1MonitoredDkimSelectorStore(
  database: TenantDatabase,
): MonitoredDkimSelectorStore {
  return {
    async list(tenantId, domain) {
      const { results } = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT selector FROM dkim_selector_provenance
         WHERE tenant_id = ? AND policy_domain = ? AND discovered_by = 'operator'
         ORDER BY selector`,
        [domain],
      ).all();
      return (results as { selector: string }[]).map(({ selector }) => selector);
    },
    async add(tenantId, domain, selector, at) {
      // Check domain membership and the probe budget in the write itself. Neither a racing
      // domain removal nor two simultaneous registrations can leave an out-of-budget row.
      const row = (await prepareTenantScoped(
        database,
        tenantId,
        `WITH scoped_domain AS (
           SELECT tenant_id, domain FROM monitored_domain WHERE tenant_id = ? AND domain = ?
         )
         INSERT INTO dkim_selector_provenance
           (tenant_id, policy_domain, selector, discovered_by, first_recorded_at)
         SELECT tenant_id, domain, ?, 'operator', ?
         FROM scoped_domain
         WHERE (SELECT COUNT(*) FROM dkim_selector_provenance
                WHERE tenant_id = scoped_domain.tenant_id AND policy_domain = scoped_domain.domain
                  AND discovered_by = 'operator' AND selector <> ?) < ?
         ON CONFLICT (tenant_id, policy_domain, selector) DO UPDATE
         SET discovered_by = CASE WHEN dkim_selector_provenance.discovered_by = 'catalogue'
                                  THEN excluded.discovered_by
                                  ELSE dkim_selector_provenance.discovered_by END
         RETURNING discovered_by`,
        [domain, selector, at, selector, MAX_MONITORED_DKIM_SELECTORS],
      ).first()) as { discovered_by: "operator" | "observed-in-report" } | null;
      if (row === null) return "unavailable";
      return row.discovered_by === "operator" ? "added" : "report-observed";
    },
    async remove(tenantId, domain, selector) {
      await prepareTenantScoped(
        database,
        tenantId,
        `DELETE FROM dkim_selector_provenance
         WHERE tenant_id = ? AND policy_domain = ? AND selector = ? AND discovered_by = 'operator'`,
        [domain, selector],
      ).run();
    },
  };
}

export interface DkimSelectorObservation {
  readonly domain: string;
  readonly selector: string;
  readonly sourceIp: string;
  readonly firstSeen: number;
  readonly lastSeen: number;
  /** Operator inclusion is a review decision, never an authenticity verdict. */
  readonly inclusionOrigin?: ReportInclusionOrigin;
}

export interface DkimSelectorQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface DkimSelectorDatabase {
  all(query: DkimSelectorQuery): Promise<readonly DkimSelectorObservationRow[]>;
}

export function createD1DkimSelectorDatabase(database: D1Database): DkimSelectorDatabase {
  return {
    async all(query: DkimSelectorQuery) {
      const result = await database
        .prepare(query.sql)
        .bind(...query.params)
        .all<DkimSelectorObservationRow>();
      return result.results;
    },
  };
}

export interface DkimSelectorObservationRow {
  readonly domain: string;
  readonly selector: string;
  readonly source_ip: string;
  readonly first_seen: number;
  readonly last_seen: number;
  readonly inclusion_origin?: ReportInclusionOrigin;
}

export async function listDkimSelectorObservations(
  database: DkimSelectorDatabase,
  tenantId: string,
  domain: string,
): Promise<readonly DkimSelectorObservation[]> {
  const requiredTenantId = tenantId.trim();
  const normalizedDomain = domain.trim().replace(/\.$/, "").toLowerCase();
  if (requiredTenantId === "" || normalizedDomain === "") {
    throw new Error("DKIM selector lookup scope is invalid.");
  }

  const rows = await database.all({
    sql: `
      SELECT
        lower(auth.domain) AS domain,
        lower(trim(auth.selector)) AS selector,
        row.source_ip,
        CASE
          WHEN report.authenticity_effective_disposition IS NULL THEN 'unassessed'
          WHEN latest_override.decision = 'include' THEN 'operator-included'
          ELSE 'authentically-included'
        END AS inclusion_origin,
        MIN(report.period_start) AS first_seen,
        MAX(report.period_end) AS last_seen
      FROM dmarc_auth_dkim AS auth
      INNER JOIN dmarc_row AS row
        ON row.tenant_id = auth.tenant_id
       AND row.id = auth.dmarc_row_id
      INNER JOIN report
        ON report.tenant_id = row.tenant_id
       AND report.id = row.report_id
      LEFT JOIN report_authenticity_override AS latest_override
        ON latest_override.tenant_id = report.tenant_id
       AND latest_override.report_id = report.id
       AND latest_override.commit_order = (
         SELECT MAX(history.commit_order)
         FROM report_authenticity_override AS history
         WHERE history.tenant_id = report.tenant_id
           AND history.report_id = report.id
       )
      WHERE auth.tenant_id = ?
        AND lower(auth.domain) = ?
        AND auth.selector IS NOT NULL
        AND trim(auth.selector) <> ''
        AND (
          report.authenticity_effective_disposition IS NULL
          OR report.authenticity_effective_disposition = 'include'
        )
      GROUP BY
        lower(auth.domain), lower(trim(auth.selector)), row.source_ip, inclusion_origin
      ORDER BY last_seen DESC, selector, row.source_ip, inclusion_origin
    `,
    params: [requiredTenantId, normalizedDomain],
  });

  return Object.freeze(
    rows.map((row) =>
      Object.freeze({
        domain: row.domain,
        selector: row.selector,
        sourceIp: row.source_ip,
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
        inclusionOrigin: row.inclusion_origin ?? "unassessed",
      }),
    ),
  );
}

export type DkimKeyObservationState = "present" | "absent" | "unresolved" | "ambiguous";
export type DkimKeyAgeGuidance =
  "current" | "plan-rotation" | "rotate-now" | "provider-managed" | "unavailable";

export const DKIM_KEY_AGE_THRESHOLDS = Object.freeze({
  planRotationAfterDays: 180,
  rotateNowAfterDays: 365,
});

export interface DkimKeyObservationQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface DkimKeyObservationRow {
  readonly domain: string;
  readonly selector: string;
  readonly lookup_name: string;
  readonly observed_at: string;
  readonly state: DkimKeyObservationState;
  readonly answer_count: number;
  readonly key_fingerprint: string | null;
  readonly cname_target: string | null;
}

export interface DkimKeyObservationDatabase {
  allDkimKeyObservations(query: DkimKeyObservationQuery): Promise<readonly DkimKeyObservationRow[]>;
}

export function createD1DkimKeyObservationDatabase(
  database: D1Database,
): DkimKeyObservationDatabase {
  return {
    async allDkimKeyObservations(query) {
      const result = await database
        .prepare(query.sql)
        .bind(...query.params)
        .all<DkimKeyObservationRow>();
      return result.results;
    },
  };
}

export interface DkimKeyRotationEvent {
  readonly at: string;
  readonly previousFingerprint: string;
  readonly fingerprint: string;
}

export interface DkimKeyObservation {
  readonly domain: string;
  readonly selector: string;
  readonly lookupName: string;
  readonly state: DkimKeyObservationState;
  readonly answerCount: number;
  readonly firstObservedAt: string | null;
  readonly lastObservedAt: string;
  readonly lastChangedAt: string | null;
  readonly rotations: readonly DkimKeyRotationEvent[];
  readonly keyFingerprint: string | null;
  readonly providerManaged: boolean;
  readonly cnameTarget: string | null;
  readonly ageDays: number | null;
  readonly ageGuidance: DkimKeyAgeGuidance;
}

export interface DkimKeyObservationStore {
  list(tenantId: string, domain: string, now?: Date): Promise<readonly DkimKeyObservation[]>;
}

/**
 * Persists the stable DKIM projection after its authoritative DNS snapshot has
 * been written. A CNAME answer wins over a TXT answer because JSON DNS
 * resolvers may follow the alias and return the provider's TXT record in the
 * same lookup; treating that TXT value as directly hosted would create false
 * key-age warnings.
 */
export async function persistDkimKeyObservations(
  database: D1Database,
  snapshot: DomainDnsSnapshot,
): Promise<void> {
  const observations = await projectSnapshotKeyObservations(snapshot);
  if (observations.length === 0) return;
  const statements = observations.map((observation) =>
    database
      .prepare(
        `INSERT INTO dkim_key_observation
           (tenant_id, snapshot_id, domain, selector, lookup_name, observed_at,
            state, answer_count, key_fingerprint, cname_target)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        snapshot.tenantId,
        snapshot.id,
        snapshot.domain,
        observation.selector,
        observation.lookupName,
        snapshot.observedAt,
        observation.state,
        observation.answerCount,
        observation.keyFingerprint,
        observation.cnameTarget,
      ),
  );
  await database.batch(statements);
}

interface PersistedSnapshotKeyObservation {
  readonly selector: string;
  readonly lookupName: string;
  readonly state: DkimKeyObservationState;
  readonly answerCount: number;
  readonly keyFingerprint: string | null;
  readonly cnameTarget: string | null;
}

async function projectSnapshotKeyObservations(
  snapshot: DomainDnsSnapshot,
): Promise<readonly PersistedSnapshotKeyObservation[]> {
  const grouped = new Map<string, DomainDnsSnapshotRecord[]>();
  for (const record of snapshot.records) {
    if (record.recordKind !== "dkim" || record.selectorKey.trim() === "") continue;
    const selector = record.selectorKey.trim().toLowerCase();
    const lookupName = normalizedDkimDomain(record.lookupName);
    const key = `${selector}\u0000${lookupName}`;
    const records = grouped.get(key) ?? [];
    records.push(record);
    grouped.set(key, records);
  }

  const projected: PersistedSnapshotKeyObservation[] = [];
  for (const [key, records] of grouped) {
    const [selector = "", lookupName = ""] = key.split("\u0000");
    const cnames = presentValues(records, "CNAME");
    if (cnames.length === 1) {
      projected.push({
        selector,
        lookupName,
        state: "present",
        answerCount: 0,
        keyFingerprint: null,
        cnameTarget: normalizedDkimDomain(cnames[0] ?? ""),
      });
      continue;
    }
    if (cnames.length > 1) {
      projected.push(ambiguousObservation(selector, lookupName, cnames.length));
      continue;
    }

    const txtValues = presentValues(records, "TXT");
    if (txtValues.length === 1) {
      projected.push({
        selector,
        lookupName,
        state: "present",
        answerCount: 1,
        keyFingerprint: await fingerprintDkimKey(txtValues[0] ?? ""),
        cnameTarget: null,
      });
      continue;
    }
    if (txtValues.length > 1) {
      projected.push(ambiguousObservation(selector, lookupName, txtValues.length));
      continue;
    }

    const unresolved = records.some((record) => record.state === "unresolved");
    projected.push({
      selector,
      lookupName,
      state: unresolved ? "unresolved" : "absent",
      answerCount: 0,
      keyFingerprint: null,
      cnameTarget: null,
    });
  }
  return Object.freeze(projected);
}

function presentValues(
  records: readonly DomainDnsSnapshotRecord[],
  recordType: "TXT" | "CNAME",
): readonly string[] {
  return records
    .filter(
      (record): record is DomainDnsSnapshotRecord & { readonly value: string } =>
        record.recordType === recordType && record.state === "present" && record.value !== null,
    )
    .map((record) => record.value);
}

function ambiguousObservation(
  selector: string,
  lookupName: string,
  answerCount: number,
): PersistedSnapshotKeyObservation {
  return {
    selector,
    lookupName,
    state: "ambiguous",
    answerCount,
    keyFingerprint: null,
    cnameTarget: null,
  };
}

async function fingerprintDkimKey(value: string): Promise<string> {
  const parsed = parseDkimRecord(value);
  const material = parsed.valid ? `${parsed.tags.k}\u0000${parsed.tags.p}` : value;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material)),
  );
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Projects the immutable snapshot-derived key-observation ledger. It does not
 * resolve DNS: a lookup would mix data from different moments and turn a
 * failed lookup into a fabricated rotation.
 */
export function createDkimKeyObservationStore(
  database: DkimKeyObservationDatabase,
): DkimKeyObservationStore {
  return {
    async list(tenantId, domain, now = new Date()) {
      const requiredTenantId = tenantId.trim();
      const normalizedDomain = normalizedDkimDomain(domain);
      if (requiredTenantId === "" || normalizedDomain === "") {
        throw new Error("DKIM key lookup scope is invalid.");
      }
      if (Number.isNaN(now.valueOf())) throw new Error("DKIM key observation time is invalid.");

      const rows = await database.allDkimKeyObservations({
        sql: `
          SELECT domain, selector, lookup_name, observed_at, state,
                 answer_count, key_fingerprint, cname_target
          FROM dkim_key_observation
          WHERE tenant_id = ?
            AND domain = ?
          ORDER BY lookup_name ASC, observed_at ASC, selector ASC
        `,
        params: [requiredTenantId, normalizedDomain],
      });
      return projectDkimKeyObservations(rows, now);
    },
  };
}

export function projectDkimKeyObservations(
  rows: readonly DkimKeyObservationRow[],
  now = new Date(),
): readonly DkimKeyObservation[] {
  if (Number.isNaN(now.valueOf())) throw new Error("DKIM key observation time is invalid.");

  const histories = new Map<string, DkimKeyObservationRow[]>();
  for (const row of rows) {
    validateDkimKeyObservationRow(row);
    const key = `${row.domain}\u0000${row.selector}\u0000${row.lookup_name}`;
    const history = histories.get(key);
    if (history === undefined) histories.set(key, [row]);
    else history.push(row);
  }

  return Object.freeze(
    [...histories.values()]
      .map((history) => projectDkimKeyHistory(history, now))
      .sort((left, right) => left.lookupName.localeCompare(right.lookupName)),
  );
}

function projectDkimKeyHistory(
  history: readonly DkimKeyObservationRow[],
  now: Date,
): DkimKeyObservation {
  const ordered = [...history].sort((left, right) =>
    left.observed_at.localeCompare(right.observed_at),
  );
  const current = ordered.at(-1);
  if (current === undefined) throw new Error("DKIM key observation history is empty.");

  let firstObservedAt: string | null = null;
  let lastFingerprint: string | null = null;
  let lastChangedAt: string | null = null;
  const rotations: DkimKeyRotationEvent[] = [];
  for (const observation of ordered) {
    if (observation.state === "present" || observation.state === "ambiguous") {
      firstObservedAt ??= observation.observed_at;
    }
    if (observation.key_fingerprint === null) continue;
    if (lastFingerprint !== null && lastFingerprint !== observation.key_fingerprint) {
      lastChangedAt = observation.observed_at;
      rotations.push(
        Object.freeze({
          at: observation.observed_at,
          previousFingerprint: lastFingerprint,
          fingerprint: observation.key_fingerprint,
        }),
      );
    }
    lastFingerprint = observation.key_fingerprint;
  }

  const providerManaged = current.cname_target !== null;
  const ageAnchor = lastChangedAt ?? firstObservedAt;
  const ageDays = ageAnchor === null ? null : ageInDays(ageAnchor, now);
  const ageGuidance = guidanceFor(current.state, providerManaged, ageDays);
  return Object.freeze({
    domain: current.domain,
    selector: current.selector,
    lookupName: current.lookup_name,
    state: current.state,
    answerCount: current.answer_count,
    firstObservedAt,
    lastObservedAt: current.observed_at,
    lastChangedAt,
    rotations: Object.freeze(rotations),
    keyFingerprint: current.key_fingerprint,
    providerManaged,
    cnameTarget: current.cname_target,
    ageDays,
    ageGuidance,
  });
}

function guidanceFor(
  state: DkimKeyObservationState,
  providerManaged: boolean,
  ageDays: number | null,
): DkimKeyAgeGuidance {
  if (state !== "present" || ageDays === null) return "unavailable";
  if (providerManaged) return "provider-managed";
  if (ageDays >= DKIM_KEY_AGE_THRESHOLDS.rotateNowAfterDays) return "rotate-now";
  if (ageDays >= DKIM_KEY_AGE_THRESHOLDS.planRotationAfterDays) return "plan-rotation";
  return "current";
}

function ageInDays(firstObservedAt: string, now: Date): number {
  const firstObserved = Date.parse(firstObservedAt);
  if (Number.isNaN(firstObserved)) throw new Error("DKIM key observation timestamp is invalid.");
  return Math.max(0, Math.floor((now.valueOf() - firstObserved) / 86_400_000));
}

function validateDkimKeyObservationRow(row: DkimKeyObservationRow): void {
  const domain = normalizedDkimDomain(row.domain);
  const selector = row.selector.trim().toLowerCase();
  const lookupName = row.lookup_name.trim().toLowerCase();
  if (
    domain === "" ||
    selector === "" ||
    lookupName === "" ||
    Number.isNaN(Date.parse(row.observed_at)) ||
    !Number.isInteger(row.answer_count) ||
    row.answer_count < 0
  ) {
    throw new Error("DKIM key observation row is invalid.");
  }
  if (
    row.state !== "present" &&
    row.state !== "absent" &&
    row.state !== "unresolved" &&
    row.state !== "ambiguous"
  ) {
    throw new Error("DKIM key observation state is invalid.");
  }
}

function normalizedDkimDomain(value: string): string {
  return value.trim().replace(/\.$/u, "").toLowerCase();
}
