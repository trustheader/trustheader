import type { SmtpProbeResultV1 } from '../assessment/prober';

export type CertificateHealthProvenance = 'observed' | 'probed';
export type CertificateHealthState =
  'expired' | 'untrusted' | 'not-expired-at-probe' | 'probe-inconclusive';
export type CertificateHealthAlertType =
  'certificate-expired' | 'certificate-not-trusted';

export const CERTIFICATE_HEALTH_LIMITATIONS = Object.freeze([
  'This view uses passive TLS reports unless external probe evidence is present; it is not a live certificate check.',
  'TLS reporting is best-effort and includes failures observed by participating senders; silence does not prove certificate health.',
  'A successful probe shows leaf expiry at one point in time but cannot prove trust across every sender trust store.',
  'Some TLS reports omit the receiving MX hostname; those alerts remain visible but cannot be assigned to per-host history.',
]);

export interface TlsRptCertificateObservation {
  readonly mxHost: string | null;
  readonly resultType: string;
  readonly observedAt: string;
  readonly failedSessionCount: number;
  readonly detail?: string | null;
}

export interface CertificateHealthSignal {
  readonly state: CertificateHealthState;
  readonly provenance: CertificateHealthProvenance;
  readonly recordedAt: string;
  readonly resultType: string | null;
  readonly failedSessionCount: number | null;
  readonly leafExpiresAt: string | null;
  readonly detail: string | null;
}

export interface CertificateHealthAlert {
  readonly type: CertificateHealthAlertType;
  readonly severity: 'critical';
  readonly mxHost: string | null;
  readonly recordedAt: string;
  readonly provenance: CertificateHealthProvenance;
  readonly failedSessionCount: number | null;
  readonly detail: string;
}

export interface MxCertificateHealth {
  readonly mxHost: string;
  readonly latestState: CertificateHealthState;
  readonly latestSignalAt: string;
  readonly provenance: readonly CertificateHealthProvenance[];
  readonly history: readonly CertificateHealthSignal[];
}

export interface CertificateHealthProjection {
  readonly hosts: readonly MxCertificateHealth[];
  readonly alerts: readonly CertificateHealthAlert[];
  readonly probeEvidence: 'unavailable' | 'provided';
  readonly unattributedAlertCount: number;
  readonly limitations: readonly string[];
}

export interface CertificateHealthProjectionInput {
  readonly observations: readonly TlsRptCertificateObservation[];
  readonly probeResults?: readonly SmtpProbeResultV1[];
}

export function projectCertificateHealth(
  input: CertificateHealthProjectionInput,
): CertificateHealthProjection {
  const historyByHost = new Map<string, CertificateHealthSignal[]>();
  const alerts: CertificateHealthAlert[] = [];

  for (const observation of input.observations) {
    const observed = observedSignal(observation.resultType);
    if (observed === null) continue;
    const { alertType, state } = observed;
    const mxHost = normalizeHost(observation.mxHost);
    const detail =
      observation.detail ??
      `TLS reports recorded ${String(observation.failedSessionCount)} failed session${observation.failedSessionCount === 1 ? '' : 's'} caused by a certificate that was ${state === 'expired' ? 'expired' : 'not trusted'}.`;
    const signal: CertificateHealthSignal = Object.freeze({
      state,
      provenance: 'observed',
      recordedAt: observation.observedAt,
      resultType: observation.resultType,
      failedSessionCount: observation.failedSessionCount,
      leafExpiresAt: null,
      detail,
    });
    if (mxHost !== null) {
      const history = historyByHost.get(mxHost) ?? [];
      history.push(signal);
      historyByHost.set(mxHost, history);
    }
    alerts.push(
      Object.freeze({
        type: alertType,
        severity: 'critical',
        mxHost,
        recordedAt: observation.observedAt,
        provenance: 'observed',
        failedSessionCount: observation.failedSessionCount,
        detail,
      }),
    );
  }

  for (const result of input.probeResults ?? []) {
    const mxHost = normalizeHost(result.target.mxHost);
    if (mxHost === null) continue;
    const leafExpiresAt = result.tls.leafExpiresAt;
    const completedTime = Date.parse(result.completedAt);
    const expiryTime =
      leafExpiresAt === null ? Number.NaN : Date.parse(leafExpiresAt);
    const hasExpiryEvidence =
      result.status === 'completed' &&
      result.starttls.negotiated &&
      Number.isFinite(completedTime) &&
      Number.isFinite(expiryTime);
    const state: CertificateHealthState = hasExpiryEvidence
      ? expiryTime <= completedTime
        ? 'expired'
        : 'not-expired-at-probe'
      : 'probe-inconclusive';
    const detail = probeDetail(result, state);
    const signal: CertificateHealthSignal = Object.freeze({
      state,
      provenance: 'probed',
      recordedAt: result.completedAt,
      resultType: null,
      failedSessionCount: null,
      leafExpiresAt,
      detail,
    });
    const history = historyByHost.get(mxHost) ?? [];
    history.push(signal);
    historyByHost.set(mxHost, history);

    if (state === 'expired') {
      alerts.push(
        Object.freeze({
          type: 'certificate-expired',
          severity: 'critical',
          mxHost,
          recordedAt: result.completedAt,
          provenance: 'probed',
          failedSessionCount: null,
          detail,
        }),
      );
    }
  }

  const hosts = [...historyByHost]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([mxHost, unsortedHistory]) => {
      const history = [...unsortedHistory].sort(compareSignals);
      const latest = history.at(-1);
      if (latest === undefined) {
        throw new Error('Certificate history unexpectedly became empty.');
      }
      const provenance = [
        ...new Set(history.map(({ provenance }) => provenance)),
      ];
      return Object.freeze({
        mxHost,
        latestState: latest.state,
        latestSignalAt: latest.recordedAt,
        provenance: Object.freeze(provenance),
        history: Object.freeze(history),
      });
    });

  return Object.freeze({
    hosts: Object.freeze(hosts),
    alerts: Object.freeze(alerts),
    probeEvidence:
      input.probeResults === undefined ? 'unavailable' : 'provided',
    unattributedAlertCount: alerts.filter(({ mxHost }) => mxHost === null)
      .length,
    limitations: CERTIFICATE_HEALTH_LIMITATIONS,
  });
}

function observedSignal(resultType: string): {
  readonly state: 'expired' | 'untrusted';
  readonly alertType: CertificateHealthAlertType;
} | null {
  if (resultType === 'certificate-expired') {
    return { state: 'expired', alertType: 'certificate-expired' };
  }
  if (resultType === 'certificate-not-trusted') {
    return { state: 'untrusted', alertType: 'certificate-not-trusted' };
  }
  return null;
}

function normalizeHost(host: string | null): string | null {
  if (host === null) return null;
  const normalized = host.trim().toLowerCase().replace(/\.$/, '');
  return normalized === '' ? null : normalized;
}

function compareSignals(
  left: CertificateHealthSignal,
  right: CertificateHealthSignal,
): number {
  return (
    Date.parse(left.recordedAt) - Date.parse(right.recordedAt) ||
    left.provenance.localeCompare(right.provenance) ||
    (left.resultType ?? '').localeCompare(right.resultType ?? '')
  );
}

function probeDetail(
  result: SmtpProbeResultV1,
  state: CertificateHealthState,
): string {
  if (state === 'expired') {
    return 'An external SMTP probe observed a leaf certificate that had expired by probe completion.';
  }
  if (state === 'not-expired-at-probe') {
    return 'An external SMTP probe observed a leaf certificate whose expiry was after probe completion; this does not prove trust across sender trust stores.';
  }
  return `The external SMTP probe did not produce certificate expiry evidence${result.error === null ? '.' : `: ${result.error.detail}`}`;
}
