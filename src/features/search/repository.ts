import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";

export const SEARCH_RESULT_LIMIT = 8;
export const SOURCE_SCAN_LIMIT = 512;

export type SearchGroupKind = "domains" | "sources" | "selectors" | "reporters" | "reports";
export interface SearchResultItem {
  readonly label: string;
  readonly detail: string;
  readonly href: string;
}
export interface SearchGroup {
  readonly kind: SearchGroupKind;
  readonly label: string;
  readonly results: readonly SearchResultItem[];
}
export interface SearchResponse {
  readonly query: string;
  readonly groups: readonly SearchGroup[];
  readonly totalResults: number;
  readonly truncated: boolean;
}
export interface SearchRepository {
  search(tenantId: string, query: string): Promise<SearchResponse>;
}
type SearchRow = Record<string, unknown> & { readonly tenant_id: string };

export function createD1SearchRepository(database: TenantDatabase): SearchRepository {
  return {
    async search(tenantId, query) {
      const pattern = `%${escapeLike(query)}%`;
      const sourceNetwork = parseNetwork(query);
      const reads = await Promise.all([
        read(
          database,
          tenantId,
          `SELECT tenant_id, domain FROM monitored_domain WHERE tenant_id = ? AND domain LIKE ? ESCAPE '\\' COLLATE NOCASE ORDER BY domain ASC LIMIT ?`,
          [pattern, SEARCH_RESULT_LIMIT + 1],
        ),
        sourceNetwork === null
          ? read(
              database,
              tenantId,
              `SELECT tenant_id, ip FROM source WHERE tenant_id = ? AND (ip LIKE ? ESCAPE '\\' COLLATE NOCASE OR as_org LIKE ? ESCAPE '\\' COLLATE NOCASE OR ptr LIKE ? ESCAPE '\\' COLLATE NOCASE) ORDER BY ip ASC LIMIT ?`,
              [pattern, pattern, pattern, SEARCH_RESULT_LIMIT + 1],
            )
          : read(
              database,
              tenantId,
              `SELECT tenant_id, ip FROM source WHERE tenant_id = ? ORDER BY ip ASC LIMIT ?`,
              [SOURCE_SCAN_LIMIT + 1],
            ),
        read(
          database,
          tenantId,
          `SELECT auth.tenant_id, auth.selector, report.policy_domain FROM dmarc_auth_dkim AS auth JOIN dmarc_row AS row ON row.tenant_id = auth.tenant_id AND row.id = auth.dmarc_row_id JOIN report ON report.tenant_id = row.tenant_id AND report.id = row.report_id WHERE auth.tenant_id = ? AND auth.selector LIKE ? ESCAPE '\\' COLLATE NOCASE GROUP BY auth.tenant_id, auth.selector, report.policy_domain ORDER BY auth.selector ASC, report.policy_domain ASC LIMIT ?`,
          [pattern, SEARCH_RESULT_LIMIT + 1],
        ),
        read(
          database,
          tenantId,
          `SELECT tenant_id, reporter_org, policy_domain FROM report WHERE tenant_id = ? AND reporter_org IS NOT NULL AND reporter_org LIKE ? ESCAPE '\\' COLLATE NOCASE GROUP BY tenant_id, reporter_org, policy_domain ORDER BY reporter_org ASC, policy_domain ASC LIMIT ?`,
          [pattern, SEARCH_RESULT_LIMIT + 1],
        ),
        read(
          database,
          tenantId,
          `SELECT tenant_id, id, policy_domain FROM report WHERE tenant_id = ? AND (CAST(id AS TEXT) LIKE ? ESCAPE '\\' OR external_report_id LIKE ? ESCAPE '\\' COLLATE NOCASE) ORDER BY received_at DESC, id DESC LIMIT ?`,
          [pattern, pattern, SEARCH_RESULT_LIMIT + 1],
        ),
      ]);
      for (const rows of reads) assertTenantRows(tenantId, rows);
      const [domainRows, rawSourceRows, selectorRows, reporterRows, reportRows] = reads;
      const sourceScanTruncated =
        sourceNetwork !== null && rawSourceRows.length > SOURCE_SCAN_LIMIT;
      const sourceRows =
        sourceNetwork === null
          ? rawSourceRows
          : rawSourceRows
              .slice(0, SOURCE_SCAN_LIMIT)
              .filter((row) => typeof row.ip === "string" && ipMatchesSearch(row.ip, query));
      const groups: SearchGroup[] = [
        group("domains", "Monitored domains", domainRows, (row) => {
          const domain = stringField(row, "domain");
          return {
            label: domain,
            detail: "Monitored domain",
            href: `/domains/${encodeURIComponent(domain)}`,
          };
        }),
        group("sources", "Source addresses", sourceRows, (row) => {
          const ip = stringField(row, "ip");
          return {
            label: ip,
            detail: "Source address",
            href: `/sources/${encodeURIComponent(ip)}`,
          };
        }),
        group("selectors", "DKIM selectors", selectorRows, (row) => {
          const selector = stringField(row, "selector");
          const domain = stringField(row, "policy_domain");
          return {
            label: selector,
            detail: domain,
            href: `/domains/${encodeURIComponent(domain)}/dkim-keys`,
          };
        }),
        group("reporters", "Reporters", reporterRows, (row) => {
          const reporter = stringField(row, "reporter_org");
          const domain = stringField(row, "policy_domain");
          return {
            label: reporter,
            detail: domain,
            href: `/reports?policyDomain=${encodeURIComponent(domain)}&reporter=${encodeURIComponent(reporter)}`,
          };
        }),
        group("reports", "Report IDs", reportRows, (row) => {
          const id = numberField(row, "id");
          const domain = stringField(row, "policy_domain");
          return {
            label: `Report ${id}`,
            detail: domain,
            href: `/reports?policyDomain=${encodeURIComponent(domain)}`,
          };
        }),
      ];
      const truncated =
        sourceScanTruncated ||
        sourceRows.length > SEARCH_RESULT_LIMIT ||
        [domainRows, selectorRows, reporterRows, reportRows].some(
          (rows) => rows.length > SEARCH_RESULT_LIMIT,
        );
      return Object.freeze({
        query,
        groups: Object.freeze(groups),
        totalResults: groups.reduce((total, current) => total + current.results.length, 0),
        truncated,
      });
    },
  };
}

async function read(
  database: TenantDatabase,
  tenantId: string,
  sql: string,
  values: unknown[],
): Promise<SearchRow[]> {
  return (await prepareTenantScoped(database, tenantId, sql, values).all()).results as SearchRow[];
}
function group(
  kind: SearchGroupKind,
  label: string,
  rows: SearchRow[],
  project: (row: SearchRow) => SearchResultItem,
): SearchGroup {
  return Object.freeze({
    kind,
    label,
    results: Object.freeze(rows.slice(0, SEARCH_RESULT_LIMIT).map(project)),
  });
}
function assertTenantRows(tenantId: string, rows: SearchRow[]): void {
  if (rows.some((row) => row.tenant_id !== tenantId))
    throw new Error("Search read returned a foreign tenant row");
}
function stringField(row: SearchRow, key: string): string {
  const value = row[key];
  if (typeof value !== "string" || value.trim() === "")
    throw new Error(`Search row has invalid ${key}`);
  return value;
}
function numberField(row: SearchRow, key: string): number {
  const value = row[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new Error(`Search row has invalid ${key}`);
  return value;
}
function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export function ipMatchesSearch(address: string, query: string): boolean {
  const network = parseNetwork(query);
  const candidate = parseIp(address);
  if (network === null || candidate === null || network.version !== candidate.version) return false;
  const shift = BigInt(network.bits - network.prefix);
  return candidate.value >> shift === network.value >> shift;
}
function parseNetwork(
  value: string,
): { version: 4 | 6; bits: number; prefix: number; value: bigint } | null {
  const parts = value.trim().split("/");
  const addressText = parts[0];
  if (parts.length > 2 || addressText === undefined || addressText === "") return null;
  const address = parseIp(addressText);
  if (address === null) return null;
  const prefix = parts.length === 1 ? address.bits : Number(parts[1]);
  return Number.isInteger(prefix) && prefix >= 0 && prefix <= address.bits
    ? { ...address, prefix }
    : null;
}
function parseIp(value: string): { version: 4 | 6; bits: number; value: bigint } | null {
  if (value.includes(":")) return parseIpv6(value);
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/u.test(part))) return null;
  const octets = parts.map(Number);
  if (octets.some((part) => part > 255)) return null;
  return {
    version: 4,
    bits: 32,
    value: octets.reduce((total, part) => (total << 8n) | BigInt(part), 0n),
  };
}
function parseIpv6(value: string): { version: 6; bits: number; value: bigint } | null {
  if (!/^[0-9a-f:]+$/iu.test(value) || value.split("::").length > 2) return null;
  const [leftText = "", rightText] = value.split("::");
  const left = leftText === "" ? [] : leftText.split(":");
  const right = rightText === undefined || rightText === "" ? [] : rightText.split(":");
  if ([...left, ...right].some((part) => !/^[0-9a-f]{1,4}$/iu.test(part))) return null;
  const missing = 8 - left.length - right.length;
  if ((rightText === undefined && missing !== 0) || (rightText !== undefined && missing < 1))
    return null;
  const words = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (words.length !== 8) return null;
  return {
    version: 6,
    bits: 128,
    value: words.reduce((total, part) => (total << 16n) | BigInt(`0x${part}`), 0n),
  };
}
