import type { DomainDnsSnapshot } from "./snapshot";
import {
  summarizeVerification,
  verifyRecord,
  type DomainVerification,
  type RequiredDnsRecord,
  type RecordStatus,
  type VerificationStatus,
} from "./records";

export type ExternalAuthorizationStatus = RecordStatus | "not-required";

export type ExternalAuthorizationHealth =
  | { readonly required: false; readonly status: "not-required" }
  | { readonly required: true; readonly status: RecordStatus };

export interface DomainHealth {
  readonly status: VerificationStatus;
  readonly observedAt: string;
  readonly isStale: boolean;
  readonly staleAfterHours: 36;
  readonly actionNeededCount: number;
  readonly uncheckedCount: number;
  readonly externalAuthorization: ExternalAuthorizationHealth;
}

export function verificationFromSnapshot(
  required: readonly RequiredDnsRecord[],
  snapshot: DomainDnsSnapshot | null,
): DomainVerification | null {
  if (snapshot === null) return null;
  const results = [];
  for (const record of required) {
    const kind = record.kind === "dmarc-policy" ? "dmarc" : "external-authorization";
    const rows = snapshot.records.filter(
      (item) => item.recordKind === kind && item.lookupName === record.name,
    );
    const unresolved =
      rows.length === 0 ||
      rows.some(
        (item) => item.state === "unresolved" || (item.state === "present" && item.value === null),
      );
    const observed = rows.flatMap(({ state, value }) =>
      state === "present" && value !== null ? [value] : [],
    );
    results.push(
      verifyRecord(record, {
        name: record.name,
        records: observed,
        unresolved,
      }),
    );
  }
  return summarizeVerification(required, results, snapshot.observedAt);
}

export function domainHealthFromSnapshot(
  required: readonly RequiredDnsRecord[],
  snapshot: DomainDnsSnapshot | null,
  now: Date,
): DomainHealth | null {
  if (snapshot === null) return null;
  const verification = verificationFromSnapshot(required, snapshot);
  if (verification === null) return null;
  return {
    status: verification.status,
    observedAt: snapshot.observedAt,
    isStale: now.getTime() - new Date(snapshot.observedAt).getTime() > 36 * 60 * 60 * 1_000,
    staleAfterHours: 36,
    actionNeededCount: verification.records.filter(
      (record) => record.status === "missing" || record.status === "mismatch",
    ).length,
    uncheckedCount: verification.records.filter((record) => record.status === "unverifiable")
      .length,
    externalAuthorization: externalAuthorizationHealth(required, verification),
  };
}

function externalAuthorizationHealth(
  required: readonly RequiredDnsRecord[],
  verification: DomainVerification,
): ExternalAuthorizationHealth {
  const record = required.find((candidate) => candidate.kind === "external-authorization");
  if (record === undefined) {
    return { required: false, status: "not-required" };
  }
  const result = verification.records.find(
    (candidate) => candidate.kind === "external-authorization" && candidate.name === record.name,
  );
  return {
    required: true,
    status: result?.status ?? "unverifiable",
  };
}
