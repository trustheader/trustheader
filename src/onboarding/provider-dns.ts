import { isDmarcCandidate, type RequiredDnsRecord } from "../domains/records";

export interface ProviderDnsRecord {
  readonly name: string;
  readonly type: "TXT";
  readonly value: string;
}

export interface ProviderDnsZone {
  readonly id: string;
  readonly name: string;
}

export interface ProviderDnsClient {
  readonly listZones: () => Promise<readonly ProviderDnsZone[]>;
  readonly listRecords: (
    zoneId: string,
    record: ProviderDnsRecord,
  ) => Promise<readonly ProviderDnsRecord[]>;
  readonly createRecord: (zoneId: string, record: ProviderDnsRecord) => Promise<void>;
}

export interface DnsReadback {
  readonly status: "present" | "absent" | "unresolved";
  readonly values?: readonly string[];
}

export interface DnsReadbackResolver {
  readonly query: (name: string, type: "TXT") => Promise<DnsReadback>;
}

export interface PublishCustomerDnsRecordsInput {
  readonly domain: string;
  readonly records: readonly RequiredDnsRecord[];
  readonly client?: ProviderDnsClient;
  readonly resolver?: DnsReadbackResolver;
}

export type CustomerDnsPublication =
  | {
      readonly status: "raw-records";
      readonly records: readonly RequiredDnsRecord[];
      readonly reason: "provider-unavailable";
    }
  | {
      readonly status: "zone-not-in-scope";
      readonly domain: string;
      readonly records: readonly RequiredDnsRecord[];
    }
  | {
      readonly status: "confirmed";
      readonly zone: ProviderDnsZone;
      readonly records: readonly RequiredDnsRecord[];
      readonly published: readonly RequiredDnsRecord[];
    }
  | {
      readonly status: "unconfirmed";
      readonly zone: ProviderDnsZone;
      readonly records: readonly RequiredDnsRecord[];
      readonly published: readonly RequiredDnsRecord[];
      readonly pending: readonly RequiredDnsRecord[];
    };

/**
 * Returns the raw-record primary flow unless a zone-scoped provider client is
 * explicitly supplied. The caller owns secret retrieval and never passes a
 * provider token through this contract.
 */
export async function publishCustomerDnsRecords(
  input: PublishCustomerDnsRecordsInput,
): Promise<CustomerDnsPublication> {
  const records = customerRecords(input.records);
  if (input.client === undefined) {
    return {
      status: "raw-records",
      records,
      reason: "provider-unavailable",
    };
  }

  const domain = normalizeDnsName(input.domain);
  validateRecordOwnership(records, domain);
  const zone = selectZone(domain, await input.client.listZones());
  if (zone === undefined) {
    return { status: "zone-not-in-scope", domain, records };
  }

  const published: RequiredDnsRecord[] = [];
  const conflicts = new Set<RequiredDnsRecord>();
  for (const record of records) {
    const providerRecord = asProviderRecord(record);
    const existing = await input.client.listRecords(zone.id, providerRecord);
    const values = existing
      .filter((candidate) => normalizeRecordName(candidate.name) === providerRecord.name)
      .map((candidate) => candidate.value);
    if (hasPolicyConflict(record, values)) {
      conflicts.add(record);
    } else if (!values.includes(record.value)) {
      await input.client.createRecord(zone.id, providerRecord);
      published.push(record);
    }
  }

  const pending = await readBack(records, input.resolver, conflicts);
  if (pending.length === 0) {
    return { status: "confirmed", zone, records, published };
  }

  return { status: "unconfirmed", zone, records, published, pending };
}

function customerRecords(records: readonly RequiredDnsRecord[]): readonly RequiredDnsRecord[] {
  return records.filter((record) => record.publishedBy === "customer");
}

function normalizeDnsName(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  if (
    normalized.length === 0 ||
    normalized.length > 253 ||
    normalized.split(".").some((label) => !isDnsLabel(label))
  ) {
    throw new Error("DNS name is invalid");
  }
  return normalized;
}

function normalizeRecordName(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  if (
    normalized.length === 0 ||
    normalized.length > 253 ||
    normalized.split(".").some((label) => !(isDnsLabel(label) || isUnderscoreDnsLabel(label)))
  ) {
    throw new Error("DNS record name is invalid");
  }
  return normalized;
}

function isDnsLabel(label: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label);
}

function isUnderscoreDnsLabel(label: string): boolean {
  return /^_[a-z0-9](?:[a-z0-9-]{0,60}[a-z0-9])?$/u.test(label);
}

function selectZone(
  domain: string,
  zones: readonly ProviderDnsZone[],
): ProviderDnsZone | undefined {
  return zones
    .map((zone) => ({ ...zone, name: normalizeDnsName(zone.name) }))
    .filter((zone) => domain === zone.name || domain.endsWith(`.${zone.name}`))
    .sort((left, right) => right.name.length - left.name.length)[0];
}

function asProviderRecord(record: RequiredDnsRecord): ProviderDnsRecord {
  return {
    name: normalizeRecordName(record.name),
    type: record.type,
    value: record.value,
  };
}

function validateRecordOwnership(records: readonly RequiredDnsRecord[], domain: string): void {
  for (const record of records) {
    const name = normalizeRecordName(record.name);
    if (name !== domain && !name.endsWith(`.${domain}`)) {
      throw new Error("DNS record does not belong to the monitored domain");
    }
  }
}

function hasPolicyConflict(record: RequiredDnsRecord, values: readonly string[]): boolean {
  if (record.kind !== "dmarc-policy") return false;
  const policies = values.filter(isDmarcCandidate);
  return policies.length > 1 || (policies.length === 1 && policies[0] !== record.value);
}

async function readBack(
  records: readonly RequiredDnsRecord[],
  resolver: DnsReadbackResolver | undefined,
  conflicts: ReadonlySet<RequiredDnsRecord>,
): Promise<readonly RequiredDnsRecord[]> {
  if (resolver === undefined) return records;

  const pending: RequiredDnsRecord[] = [];
  for (const record of records) {
    if (conflicts.has(record)) {
      pending.push(record);
      continue;
    }
    try {
      const response = await resolver.query(normalizeRecordName(record.name), "TXT");
      const values = response.values ?? [];
      if (
        response.status !== "present" ||
        !values.includes(record.value) ||
        hasPolicyConflict(record, values)
      ) {
        pending.push(record);
      }
    } catch {
      pending.push(record);
    }
  }
  return pending;
}
