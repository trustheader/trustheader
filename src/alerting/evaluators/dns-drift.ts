import type { AlertEvaluationSignal, AlertRuleEvaluatorV1 } from "../evaluation";
import { prepareTenantScoped } from "../../data/tenant";
import type {
  DomainDnsSnapshot,
  DomainDnsSnapshotRecord,
  SnapshotRecordKind,
} from "../../domains/snapshot";

const RULE_TYPE = "dns-drift-policy-downgrade";
const DRIFT_RECORD_KINDS = new Set<SnapshotRecordKind>([
  "dmarc",
  "spf",
  "dkim",
  "mx",
  "mta-sts",
  "tls-rpt",
]);

export interface DnsDriftComparison {
  readonly previous: DomainDnsSnapshot;
  readonly current: DomainDnsSnapshot;
}

export interface DnsDriftAttributionQuery {
  readonly tenantId: string;
  readonly domain: string;
  readonly recordName: string;
  readonly previousObservedAt: string;
  readonly currentObservedAt: string;
}

export interface DnsDriftProvider {
  loadConsecutiveSnapshots(tenantId: string, domain: string): Promise<DnsDriftComparison | null>;
  hasAttributedChange(input: DnsDriftAttributionQuery): Promise<boolean>;
}

interface SnapshotHeaderRow {
  readonly tenant_id: string;
  readonly id: string;
  readonly domain: string;
  readonly observed_at: string;
  readonly trigger: DomainDnsSnapshot["trigger"];
}

interface SnapshotRecordRow {
  readonly snapshot_id: string;
  readonly record_kind: DomainDnsSnapshotRecord["recordKind"];
  readonly lookup_name: string;
  readonly record_type: DomainDnsSnapshotRecord["recordType"];
  readonly selector_key: string;
  readonly answer_index: number;
  readonly state: DomainDnsSnapshotRecord["state"];
  readonly value: string | null;
  readonly preference: number | null;
  readonly error_code: string | null;
}

export function createD1DnsDriftProvider(database: D1Database): DnsDriftProvider {
  return {
    async loadConsecutiveSnapshots(tenantId, domain) {
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, id, domain, observed_at, trigger
         FROM domain_dns_snapshot
         WHERE tenant_id = ? AND domain = ?
         ORDER BY observed_at DESC, id DESC
         LIMIT 2`,
        [requiredDomain(domain)],
      ).all();
      const headers = result.results as SnapshotHeaderRow[];
      if (headers.length < 2) return null;
      const current = headers[0];
      const previous = headers[1];
      if (current === undefined || previous === undefined) return null;
      assertHeaderIdentity(current, tenantId, domain);
      assertHeaderIdentity(previous, tenantId, domain);
      const records = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT snapshot_id, record_kind, lookup_name, record_type,
                selector_key, answer_index, state, value, preference, error_code
         FROM domain_dns_snapshot_record
         WHERE tenant_id = ? AND snapshot_id IN (?, ?)
         ORDER BY snapshot_id, lookup_name, record_type, selector_key, answer_index`,
        [current.id, previous.id],
      ).all();
      const rows = records.results as SnapshotRecordRow[];
      return {
        previous: snapshotFromRows(previous, rows),
        current: snapshotFromRows(current, rows),
      };
    },

    async hasAttributedChange(input) {
      const previousAt = requiredTimestamp(
        input.previousObservedAt,
        "previous snapshot observation",
      );
      const currentAt = requiredTimestamp(input.currentObservedAt, "current snapshot observation");
      if (previousAt > currentAt) {
        throw new Error("DNS snapshot comparison is out of order");
      }
      const row = await prepareTenantScoped(
        database,
        input.tenantId,
        `SELECT change_id
         FROM domain_change
         WHERE tenant_id = ? AND domain = ? AND record_name = ?
           AND at >= ? AND at <= ?
         ORDER BY at DESC
         LIMIT 1`,
        [
          requiredDomain(input.domain),
          requiredRecordName(input.recordName),
          input.previousObservedAt,
          input.currentObservedAt,
        ],
      ).first();
      return row !== null;
    },
  };
}

export function createDnsDriftEvaluator(provider: DnsDriftProvider): AlertRuleEvaluatorV1 {
  return {
    ruleType: RULE_TYPE,
    async evaluate(context) {
      if (context.policyDomain === null) {
        throw new Error("DNS drift evaluation must be domain-scoped");
      }
      const comparison = await provider.loadConsecutiveSnapshots(
        context.tenantId,
        context.policyDomain,
      );
      if (comparison === null) return null;
      assertComparisonIdentity(comparison, context.tenantId, context.policyDomain);
      const changes = compareSnapshots(comparison);
      const unattributed: DnsRecordChange[] = [];
      for (const change of changes) {
        const attributed = await provider.hasAttributedChange({
          tenantId: context.tenantId,
          domain: context.policyDomain,
          recordName: change.recordName,
          previousObservedAt: comparison.previous.observedAt,
          currentObservedAt: comparison.current.observedAt,
        });
        if (!attributed) unattributed.push(change);
      }
      if (unattributed.length === 0) return null;
      return driftSignal(comparison, unattributed);
    },
  };
}

interface ExactAnswer {
  readonly state: "present" | "absent";
  readonly value: string | null;
  readonly preference: number | null;
}

interface DnsRecordChange {
  readonly change: "removal" | "modification";
  readonly recordKind: SnapshotRecordKind;
  readonly recordName: string;
  readonly recordType: DomainDnsSnapshotRecord["recordType"];
  readonly selectorKey: string;
  readonly before: readonly ExactAnswer[];
  readonly after: readonly ExactAnswer[];
  readonly policyDowngrade: boolean;
}

function compareSnapshots(comparison: DnsDriftComparison): readonly DnsRecordChange[] {
  const previous = groupedRecords(comparison.previous.records);
  const current = groupedRecords(comparison.current.records);
  const changes: DnsRecordChange[] = [];
  for (const [key, beforeRecords] of previous) {
    const afterRecords = current.get(key);
    // A lookup omitted from either snapshot is unchecked, not absent.
    if (afterRecords === undefined) continue;
    if (hasUnresolved(beforeRecords) || hasUnresolved(afterRecords)) continue;
    const before = exactAnswers(beforeRecords);
    const after = exactAnswers(afterRecords);
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    const first = beforeRecords[0];
    if (first === undefined) continue;
    changes.push({
      change:
        before.some((answer) => answer.state === "present") &&
        after.every((answer) => answer.state === "absent")
          ? "removal"
          : "modification",
      recordKind: first.recordKind,
      recordName: first.lookupName,
      recordType: first.recordType,
      selectorKey: first.selectorKey,
      before,
      after,
      policyDowngrade: first.recordKind === "dmarc" && dmarcDowngraded(before, after),
    });
  }
  return changes;
}

function groupedRecords(
  records: readonly DomainDnsSnapshotRecord[],
): ReadonlyMap<string, readonly DomainDnsSnapshotRecord[]> {
  const grouped = new Map<string, DomainDnsSnapshotRecord[]>();
  for (const record of records) {
    if (!DRIFT_RECORD_KINDS.has(record.recordKind)) continue;
    const key = [record.recordKind, record.lookupName, record.recordType, record.selectorKey].join(
      "\u0000",
    );
    const group = grouped.get(key) ?? [];
    group.push(record);
    grouped.set(key, group);
  }
  return grouped;
}

function hasUnresolved(records: readonly DomainDnsSnapshotRecord[]): boolean {
  return records.some((record) => record.state === "unresolved");
}

function exactAnswers(records: readonly DomainDnsSnapshotRecord[]): readonly ExactAnswer[] {
  return records
    .map((record): ExactAnswer => {
      if (record.state === "unresolved") {
        throw new Error("unresolved DNS answer cannot be compared");
      }
      return {
        state: record.state,
        value: record.value,
        preference: record.preference,
      };
    })
    .sort((left, right) => answerSortKey(left).localeCompare(answerSortKey(right)));
}

function answerSortKey(answer: ExactAnswer): string {
  return `${answer.state}\u0000${answer.value ?? ""}\u0000${String(answer.preference ?? "")}`;
}

interface DmarcPosture {
  readonly policy: number;
  readonly subdomainPolicy: number;
  readonly nonExistentSubdomainPolicy: number;
  readonly percentage: number;
  readonly testing: boolean;
}

function dmarcDowngraded(before: readonly ExactAnswer[], after: readonly ExactAnswer[]): boolean {
  const previous = dmarcPosture(before);
  if (previous === null) return false;
  const current = dmarcPosture(after);
  // Deleting or breaking an existing DMARC record removes DMARC enforcement.
  if (current === null) return true;
  const hadEnforcedPolicy =
    previous.policy > 0 || previous.subdomainPolicy > 0 || previous.nonExistentSubdomainPolicy > 0;
  return (
    current.policy < previous.policy ||
    current.subdomainPolicy < previous.subdomainPolicy ||
    current.nonExistentSubdomainPolicy < previous.nonExistentSubdomainPolicy ||
    current.percentage < previous.percentage ||
    (!previous.testing && current.testing && hadEnforcedPolicy)
  );
}

function dmarcPosture(answers: readonly ExactAnswer[]): DmarcPosture | null {
  const values = answers.filter(
    (answer): answer is ExactAnswer & { readonly value: string } =>
      answer.state === "present" && answer.value !== null,
  );
  if (values.length !== 1) return null;
  const tags = new Map<string, string>();
  for (const part of values[0]?.value.split(";") ?? []) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    tags.set(
      part.slice(0, separator).trim().toLowerCase(),
      part
        .slice(separator + 1)
        .trim()
        .toLowerCase(),
    );
  }
  if (tags.get("v")?.toLowerCase() !== "dmarc1") return null;
  const policy = policyStrength(tags.get("p"));
  if (policy === null) return null;
  const rawSp = tags.get("sp");
  const subdomainPolicy = rawSp === undefined ? policy : policyStrength(rawSp);
  if (subdomainPolicy === null) return null;
  const rawNp = tags.get("np");
  const nonExistentSubdomainPolicy = rawNp === undefined ? subdomainPolicy : policyStrength(rawNp);
  if (nonExistentSubdomainPolicy === null) return null;
  const rawTesting = tags.get("t");
  if (rawTesting !== undefined && rawTesting !== "y" && rawTesting !== "n") {
    return null;
  }
  const testing = rawTesting === "y";
  const percentageText = tags.get("pct");
  const percentage =
    percentageText === undefined
      ? 100
      : /^\d+$/u.test(percentageText)
        ? Number(percentageText)
        : Number.NaN;
  if (!Number.isInteger(percentage) || percentage < 0 || percentage > 100) {
    return null;
  }
  return { policy, subdomainPolicy, nonExistentSubdomainPolicy, percentage, testing };
}

function policyStrength(policy: string | undefined): number | null {
  if (policy === "none") return 0;
  if (policy === "quarantine") return 1;
  if (policy === "reject") return 2;
  return null;
}

function driftSignal(
  comparison: DnsDriftComparison,
  changes: readonly DnsRecordChange[],
): AlertEvaluationSignal {
  const downgrade = changes.some((change) => change.policyDowngrade);
  return {
    value: changes.length,
    eventType: downgrade ? "dns-policy-downgrade" : "dns-record-drift",
    eventKey: `${RULE_TYPE}:${comparison.current.domain}:${comparison.current.id}`,
    severity: downgrade ? "critical" : "warn",
    detail: JSON.stringify({
      previousObservedAt: comparison.previous.observedAt,
      currentObservedAt: comparison.current.observedAt,
      trustheaderInitiated: false,
      changes,
    }),
  };
}

function snapshotFromRows(
  header: SnapshotHeaderRow,
  rows: readonly SnapshotRecordRow[],
): DomainDnsSnapshot {
  return Object.freeze({
    id: header.id,
    tenantId: header.tenant_id,
    domain: header.domain,
    observedAt: header.observed_at,
    trigger: header.trigger,
    records: Object.freeze(
      rows
        .filter((row) => row.snapshot_id === header.id)
        .map((row) =>
          Object.freeze({
            recordKind: row.record_kind,
            lookupName: row.lookup_name,
            recordType: row.record_type,
            selectorKey: row.selector_key,
            answerIndex: row.answer_index,
            state: row.state,
            value: row.value,
            preference: row.preference,
            errorCode: row.error_code,
          }),
        ),
    ),
  });
}

function assertHeaderIdentity(header: SnapshotHeaderRow, tenantId: string, domain: string): void {
  if (header.tenant_id !== tenantId || header.domain !== domain) {
    throw new Error("DNS snapshot read returned a foreign tenant or domain row");
  }
}

function assertComparisonIdentity(
  comparison: DnsDriftComparison,
  tenantId: string,
  domain: string,
): void {
  for (const snapshot of [comparison.previous, comparison.current]) {
    if (snapshot.tenantId !== tenantId || snapshot.domain !== domain) {
      throw new Error("DNS drift provider returned a foreign tenant or domain snapshot");
    }
    requiredTimestamp(snapshot.observedAt, "snapshot observation");
  }
  if (Date.parse(comparison.previous.observedAt) > Date.parse(comparison.current.observedAt)) {
    throw new Error("DNS snapshot comparison is out of order");
  }
}

function requiredDomain(domain: string): string {
  const value = domain.trim().toLowerCase();
  if (value === "") throw new Error("DNS drift domain is required");
  return value;
}

function requiredRecordName(recordName: string): string {
  const value = recordName.trim().toLowerCase();
  if (value === "") throw new Error("DNS drift record name is required");
  return value;
}

function requiredTimestamp(value: string, label: string): number {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error(`${label} is invalid`);
  return timestamp;
}
