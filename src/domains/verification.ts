import { decodeTxtPresentation } from '../assessment/checks/txt';
import type { DomainDnsSnapshot } from './snapshot';
import {
  summarizeVerification,
  verifyRecord,
  type DomainVerification,
  type RequiredDnsRecord,
  type VerificationStatus,
} from './records';

export interface DomainHealth {
  readonly status: VerificationStatus;
  readonly observedAt: string;
  readonly isStale: boolean;
  readonly staleAfterHours: 36;
  readonly actionNeededCount: number;
  readonly uncheckedCount: number;
}

export function verificationFromSnapshot(
  required: readonly RequiredDnsRecord[],
  snapshot: DomainDnsSnapshot | null,
): DomainVerification | null {
  if (snapshot === null) return null;
  const results = [];
  for (const record of required) {
    const kind =
      record.kind === 'dmarc-policy' ? 'dmarc' : 'external-authorization';
    const rows = snapshot.records.filter(
      (item) => item.recordKind === kind && item.lookupName === record.name,
    );
    let unresolved =
      rows.length === 0 || rows.some((item) => item.state === 'unresolved');
    const observed: string[] = [];
    for (const item of rows) {
      if (item.state !== 'present' || item.value === null) continue;
      const decoded = decodeTxtPresentation(item.value, {
        allowUnquoted: true,
      });
      if (decoded === null) {
        unresolved = true;
      } else {
        observed.push(decoded);
      }
    }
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
    isStale:
      now.getTime() - new Date(snapshot.observedAt).getTime() >
      36 * 60 * 60 * 1_000,
    staleAfterHours: 36,
    actionNeededCount: verification.records.filter(
      (record) => record.status === 'missing' || record.status === 'mismatch',
    ).length,
    uncheckedCount: verification.records.filter(
      (record) => record.status === 'unverifiable',
    ).length,
  };
}
