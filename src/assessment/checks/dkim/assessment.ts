import type { Resolver } from '../../../shared/resolver';
import type { DkimSelectorObservation } from '../../../storage/dkim-selectors';
import { decodeTxtPresentation } from '../txt';
import { inspectDkimPublicKey, type DkimKeyInspection } from './key';
import { parseDkimRecord, type ParsedDkimRecord } from './record';

export type DkimSelectorPosture =
  | 'pass'
  | 'weak'
  | 'critical'
  | 'missing'
  | 'revoked'
  | 'testing'
  | 'invalid'
  | 'error';

export interface DkimSelectorAssessment {
  readonly domain: string;
  readonly selector: string;
  readonly sourceIps: readonly string[];
  readonly firstSeen: number;
  readonly lastSeen: number;
  readonly dnsName: string;
  readonly posture: DkimSelectorPosture;
  readonly record: ParsedDkimRecord | null;
  readonly key: DkimKeyInspection | null;
  readonly stale: boolean;
  readonly detail: string;
  readonly remediation: string | null;
}

export interface DkimAssessmentOptions {
  readonly now?: number;
  readonly staleAfterSeconds?: number;
  readonly subtle?: SubtleCrypto;
}

export function assessDkimSelectors(
  observations: readonly DkimSelectorObservation[],
  resolver: Resolver,
  options: DkimAssessmentOptions = {},
): Promise<readonly DkimSelectorAssessment[]> {
  return assessGroupedSelectors(
    groupObservations(observations),
    resolver,
    options,
  );
}

interface GroupedObservation {
  readonly domain: string;
  readonly selector: string;
  readonly sourceIps: readonly string[];
  readonly firstSeen: number;
  readonly lastSeen: number;
}

const DEFAULT_STALE_AFTER_SECONDS = 365 * 24 * 60 * 60;
const ROTATION_REMEDIATION =
  'Publish and verify a replacement selector before signing with it. Keep the previous key published during an overlap window for in-flight mail, stop using it, then remove or revoke it only after the overlap ends.';

async function assessGroupedSelectors(
  observations: readonly GroupedObservation[],
  resolver: Resolver,
  options: DkimAssessmentOptions,
): Promise<readonly DkimSelectorAssessment[]> {
  const assessments: DkimSelectorAssessment[] = [];
  const staleAfter = options.staleAfterSeconds ?? DEFAULT_STALE_AFTER_SECONDS;
  if (!Number.isFinite(staleAfter) || staleAfter < 0) {
    throw new Error('DKIM selector staleness threshold is invalid.');
  }

  for (const observation of observations) {
    const dnsName = `${observation.selector}._domainkey.${observation.domain}`;
    const stale = observation.lastSeen - observation.firstSeen >= staleAfter;
    let response;
    try {
      response = await resolver.query(dnsName, 'TXT');
    } catch {
      assessments.push(
        result(
          observation,
          dnsName,
          'error',
          null,
          null,
          stale,
          'The selector DNS lookup failed.',
          null,
        ),
      );
      continue;
    }
    if (
      response.transport !== 'json' ||
      (response.message.Status !== 0 && response.message.Status !== 3)
    ) {
      assessments.push(
        result(
          observation,
          dnsName,
          'error',
          null,
          null,
          stale,
          'The selector DNS response was inconclusive.',
          null,
        ),
      );
      continue;
    }
    const txtRecords = (response.message.Answer ?? []).filter(
      ({ type }) => type === 16,
    );
    if (response.message.Status === 3 || txtRecords.length === 0) {
      assessments.push(
        result(
          observation,
          dnsName,
          'missing',
          null,
          null,
          stale,
          'A selector observed in stored reports has no published DKIM key record.',
          ROTATION_REMEDIATION,
        ),
      );
      continue;
    }
    if (txtRecords.length !== 1) {
      assessments.push(
        result(
          observation,
          dnsName,
          'invalid',
          null,
          null,
          stale,
          'More than one DKIM TXT record is published for this selector.',
          ROTATION_REMEDIATION,
        ),
      );
      continue;
    }
    const rawRecord = decodeTxtPresentation(txtRecords[0]?.data ?? '', {
      allowUnquoted: true,
    });
    if (rawRecord === null) {
      assessments.push(
        result(
          observation,
          dnsName,
          'invalid',
          null,
          null,
          stale,
          'The DKIM TXT presentation is malformed.',
          ROTATION_REMEDIATION,
        ),
      );
      continue;
    }
    const record = parseDkimRecord(rawRecord);
    const key = await inspectDkimPublicKey(
      record,
      options.subtle ?? crypto.subtle,
    );
    if (key.status === 'revoked') {
      assessments.push(
        result(
          observation,
          dnsName,
          'revoked',
          record,
          key,
          stale,
          'The observed selector is explicitly revoked and cannot verify mail that still uses it.',
          ROTATION_REMEDIATION,
        ),
      );
      continue;
    }
    if (!record.valid) {
      assessments.push(
        result(
          observation,
          dnsName,
          'invalid',
          record,
          key,
          stale,
          'The DKIM key record is invalid.',
          ROTATION_REMEDIATION,
        ),
      );
      continue;
    }
    if (key.status !== 'valid') {
      assessments.push(
        result(
          observation,
          dnsName,
          'invalid',
          record,
          key,
          stale,
          key.issue,
          ROTATION_REMEDIATION,
        ),
      );
      continue;
    }
    if (record.tags.t.includes('y')) {
      assessments.push(
        result(
          observation,
          dnsName,
          'testing',
          record,
          key,
          stale,
          'The key is in testing mode; verifiers must not treat a failed signature differently from unsigned mail.',
          ROTATION_REMEDIATION,
        ),
      );
      continue;
    }
    const posture =
      key.keyType === 'rsa' && key.bits < 1_024
        ? 'critical'
        : key.keyType === 'rsa' && key.bits < 2_048
          ? 'weak'
          : 'pass';
    const strengthDetail =
      posture === 'critical'
        ? `The ${String(key.bits)}-bit RSA key is below the 1024-bit protocol floor.`
        : posture === 'weak'
          ? `The ${String(key.bits)}-bit RSA key is technically usable but below the current 2048-bit operational minimum.`
          : key.keyType === 'rsa'
            ? `The ${String(key.bits)}-bit RSA key meets the current operational minimum.`
            : 'The Ed25519 public key is well-formed.';
    const persistenceDetail = stale
      ? ` The selector persisted across at least ${String(staleAfter)} seconds of report history, which may indicate an absent rotation policy.`
      : '';
    assessments.push(
      result(
        observation,
        dnsName,
        posture,
        record,
        key,
        stale,
        strengthDetail + persistenceDetail,
        posture === 'pass' && !stale ? null : ROTATION_REMEDIATION,
      ),
    );
  }
  return Object.freeze(assessments);
}

function groupObservations(
  observations: readonly DkimSelectorObservation[],
): readonly GroupedObservation[] {
  const grouped = new Map<
    string,
    {
      domain: string;
      selector: string;
      sourceIps: Set<string>;
      firstSeen: number;
      lastSeen: number;
    }
  >();
  for (const observation of observations) {
    const domain = observation.domain.trim().replace(/\.$/, '').toLowerCase();
    const selector = observation.selector.trim().toLowerCase();
    if (
      domain === '' ||
      selector === '' ||
      observation.sourceIp.trim() === '' ||
      !Number.isSafeInteger(observation.firstSeen) ||
      !Number.isSafeInteger(observation.lastSeen) ||
      observation.firstSeen < 0 ||
      observation.lastSeen < observation.firstSeen
    ) {
      throw new Error('DKIM selector observation is invalid.');
    }
    const key = `${domain}\u0000${selector}`;
    const existing = grouped.get(key);
    if (existing === undefined) {
      grouped.set(key, {
        domain,
        selector,
        sourceIps: new Set([observation.sourceIp]),
        firstSeen: observation.firstSeen,
        lastSeen: observation.lastSeen,
      });
      continue;
    }
    existing.sourceIps.add(observation.sourceIp);
    existing.firstSeen = Math.min(existing.firstSeen, observation.firstSeen);
    existing.lastSeen = Math.max(existing.lastSeen, observation.lastSeen);
  }
  return Object.freeze(
    [...grouped.values()]
      .sort((left, right) =>
        `${left.domain}\u0000${left.selector}`.localeCompare(
          `${right.domain}\u0000${right.selector}`,
        ),
      )
      .map(({ sourceIps, ...observation }) =>
        Object.freeze({
          ...observation,
          sourceIps: Object.freeze([...sourceIps].sort()),
        }),
      ),
  );
}

function result(
  observation: GroupedObservation,
  dnsName: string,
  posture: DkimSelectorPosture,
  record: ParsedDkimRecord | null,
  key: DkimKeyInspection | null,
  stale: boolean,
  detail: string,
  remediation: string | null,
): DkimSelectorAssessment {
  return Object.freeze({
    ...observation,
    dnsName,
    posture,
    record,
    key,
    stale,
    detail,
    remediation,
  });
}
