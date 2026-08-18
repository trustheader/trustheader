import { describe, expect, it } from 'vitest';
import type { SmtpProbeResultV1 } from '../../src/assessment/prober';
import { projectCertificateHealth } from '../../src/analytics/certificate-health';

describe('certificate health projection', () => {
  it('surfaces certificate failures as per-MX observed alerts and history', () => {
    const projection = projectCertificateHealth({
      observations: [
        {
          mxHost: 'MX1.Example.Test.',
          resultType: 'certificate-expired',
          observedAt: '2026-08-16T00:00:00Z',
          failedSessionCount: 2,
        },
        {
          mxHost: 'mx1.example.test',
          resultType: 'certificate-not-trusted',
          observedAt: '2026-08-17T00:00:00Z',
          failedSessionCount: 3,
          detail: 'A sender rejected the certificate chain.',
        },
        {
          mxHost: 'mx1.example.test',
          resultType: 'starttls-not-supported',
          observedAt: '2026-08-18T00:00:00Z',
          failedSessionCount: 1,
        },
      ],
    });

    expect(projection.hosts).toHaveLength(1);
    expect(projection.hosts[0]).toMatchObject({
      mxHost: 'mx1.example.test',
      latestState: 'untrusted',
      latestSignalAt: '2026-08-17T00:00:00Z',
      provenance: ['observed'],
    });
    expect(projection.hosts[0]?.history).toEqual([
      expect.objectContaining({
        state: 'expired',
        provenance: 'observed',
        failedSessionCount: 2,
      }),
      expect.objectContaining({
        state: 'untrusted',
        provenance: 'observed',
        failedSessionCount: 3,
      }),
    ]);
    expect(projection.alerts).toEqual([
      expect.objectContaining({
        type: 'certificate-expired',
        severity: 'critical',
        mxHost: 'mx1.example.test',
        provenance: 'observed',
      }),
      expect.objectContaining({
        type: 'certificate-not-trusted',
        severity: 'critical',
        mxHost: 'mx1.example.test',
        provenance: 'observed',
      }),
    ]);
  });

  it('preserves prober provenance and classifies expiry only at probe time', () => {
    const projection = projectCertificateHealth({
      observations: [
        {
          mxHost: 'mx1.example.test',
          resultType: 'certificate-expired',
          observedAt: '2026-08-16T00:00:00Z',
          failedSessionCount: 1,
        },
      ],
      probeResults: [
        completedProbe(
          'mx1.example.test',
          '2026-08-18T00:00:00Z',
          '2026-09-18T00:00:00Z',
        ),
        completedProbe(
          'mx2.example.test',
          '2026-08-18T00:00:00Z',
          '2026-08-17T00:00:00Z',
        ),
      ],
    });

    expect(projection.probeEvidence).toBe('provided');
    expect(projection.hosts).toEqual([
      expect.objectContaining({
        mxHost: 'mx1.example.test',
        latestState: 'not-expired-at-probe',
        provenance: ['observed', 'probed'],
        history: [
          expect.objectContaining({ provenance: 'observed', state: 'expired' }),
          expect.objectContaining({
            provenance: 'probed',
            state: 'not-expired-at-probe',
            leafExpiresAt: '2026-09-18T00:00:00Z',
          }),
        ],
      }),
      expect.objectContaining({
        mxHost: 'mx2.example.test',
        latestState: 'expired',
        provenance: ['probed'],
      }),
    ]);
    expect(projection.alerts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'certificate-expired',
          mxHost: 'mx2.example.test',
          provenance: 'probed',
        }),
      ]),
    );
  });

  it('returns unattributed alerts and plain UI limitations without live claims', () => {
    const projection = projectCertificateHealth({
      observations: [
        {
          mxHost: null,
          resultType: 'certificate-expired',
          observedAt: '2026-08-18T00:00:00Z',
          failedSessionCount: 4,
        },
      ],
    });

    expect(projection.hosts).toEqual([]);
    expect(projection.alerts).toEqual([
      expect.objectContaining({
        type: 'certificate-expired',
        mxHost: null,
        provenance: 'observed',
      }),
    ]);
    expect(projection.unattributedAlertCount).toBe(1);
    expect(projection.probeEvidence).toBe('unavailable');
    expect(projection.limitations.join(' ')).toContain(
      'not a live certificate check',
    );
    expect(projection.limitations.join(' ')).toContain(
      'silence does not prove certificate health',
    );
    expect(projection.limitations.join(' ')).toContain(
      'cannot prove trust across every sender trust store',
    );
  });

  it('keeps a failed external probe inconclusive without raising a certificate alert', () => {
    const projection = projectCertificateHealth({
      observations: [],
      probeResults: [failedProbe('mx1.example.test')],
    });

    expect(projection.hosts).toEqual([
      expect.objectContaining({
        mxHost: 'mx1.example.test',
        latestState: 'probe-inconclusive',
        provenance: ['probed'],
      }),
    ]);
    expect(projection.alerts).toEqual([]);
  });
});

function completedProbe(
  mxHost: string,
  completedAt: string,
  leafExpiresAt: string,
): SmtpProbeResultV1 {
  return {
    version: 'smtp-probe.v1',
    requestId: `probe-${mxHost}`,
    target: {
      policyDomain: 'example.test',
      mxHost,
      port: 25,
    },
    status: 'completed',
    startedAt: '2026-08-17T23:59:00Z',
    completedAt,
    starttls: {
      advertised: true,
      negotiated: true,
      replyCode: 220,
      failure: null,
    },
    tls: {
      version: 'TLSv1.3',
      cipher: 'TLS_AES_256_GCM_SHA384',
      peerNameMatched: true,
      peerCertificates: [
        {
          position: 0,
          subject: `CN=${mxHost}`,
          issuer: 'CN=Test CA',
          serialNumber: '01',
          notBefore: '2026-07-01T00:00:00Z',
          notAfter: leafExpiresAt,
          sha256Fingerprint: 'aa',
          spkiSha256: 'bb',
        },
      ],
      leafExpiresAt,
    },
    tlsa: {
      status: 'not-evaluated',
      dnssecValidated: false,
      matchedRecordIndexes: [],
      detail: null,
    },
    error: null,
  };
}

function failedProbe(mxHost: string): SmtpProbeResultV1 {
  const failure = {
    code: 'connection-failed',
    detail: 'The probe could not connect to the MX host.',
    retryable: true,
  };
  return {
    version: 'smtp-probe.v1',
    requestId: `probe-${mxHost}`,
    target: {
      policyDomain: 'example.test',
      mxHost,
      port: 25,
    },
    status: 'failed',
    startedAt: '2026-08-17T23:59:00Z',
    completedAt: '2026-08-18T00:00:00Z',
    starttls: {
      advertised: false,
      negotiated: false,
      replyCode: null,
      failure,
    },
    tls: {
      version: null,
      cipher: null,
      peerNameMatched: null,
      peerCertificates: [],
      leafExpiresAt: null,
    },
    tlsa: {
      status: 'not-evaluated',
      dnssecValidated: false,
      matchedRecordIndexes: [],
      detail: null,
    },
    error: failure,
  };
}
