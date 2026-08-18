import { describe, expect, it } from 'vitest';

import {
  createCentralReportAddress,
  createExternalAuthorizationRecord,
  generateReportToken,
  isRecipientWithinReportingDomain,
  resolveIngestAddress,
  type IngestAddressRoute,
} from '../../src/ingest/addressing';

const token = '000102030405060708090a0b0c0d0e0f1011121314151617';
const centralRoute: IngestAddressRoute = {
  tenantId: 'tenant-a',
  domain: 'policy.example',
  ingestMode: 'central',
  reportToken: token,
  active: true,
};

describe('ingest addressing', () => {
  it.each([
    ['TOKEN@REPORTS.EXAMPLE.', 'reports.example', true],
    ['token@tenant.reports.example', 'reports.example', true],
    ['token@example', 'reports.example', false],
    ['token@notifications.example', 'reports.example', false],
    ['', 'reports.example', false],
    ['not-an-address', 'reports.example', false],
  ])(
    'classifies envelope recipient %s against %s',
    (recipient, reportingDomain, expected) => {
      expect(isRecipientWithinReportingDomain(recipient, reportingDomain)).toBe(
        expected,
      );
    },
  );

  it('generates an email-safe report token with 192 bits of randomness', () => {
    const generated = generateReportToken((bytes) => {
      bytes.forEach((_, index) => {
        bytes[index] = index;
      });
      return bytes;
    });

    expect(generated).toBe(token);
  });

  it('derives a stable catch-all address from the persisted token', () => {
    expect(createCentralReportAddress(token, 'Reports.Example.')).toBe(
      `${token}@reports.example`,
    );
  });

  it('builds the external-report authorization record in the destination zone', () => {
    expect(
      createExternalAuthorizationRecord('policy.example', 'reports.example'),
    ).toEqual({
      name: 'policy.example._report._dmarc.reports.example',
      value: 'v=DMARC1;',
    });
  });

  it('converts an internationalized policy domain to its DNS A-label', () => {
    expect(
      createExternalAuthorizationRecord('bücher.example', 'reports.example'),
    ).toMatchObject({
      name: 'xn--bcher-kva.example._report._dmarc.reports.example',
    });
  });

  it.each(['policy.example\\attacker.example', '127.1', '192.0.2.1'])(
    'rejects a confusing non-domain authorization name: %s',
    (domain) => {
      expect(() =>
        createExternalAuthorizationRecord(domain, 'reports.example'),
      ).toThrow('external authorization domains are invalid');
    },
  );

  it('resolves a catch-all token address to its tenant and domain', () => {
    expect(
      resolveIngestAddress(`${token}@reports.example`, 'reports.example', [
        centralRoute,
      ]),
    ).toEqual({
      status: 'resolved',
      tenantId: 'tenant-a',
      domain: 'policy.example',
      ingestMode: 'central',
    });
  });

  it('resolves a subaddressed token to the same central route', () => {
    expect(
      resolveIngestAddress(
        `aggregate+${token}@reports.example`,
        'reports.example',
        [centralRoute],
      ),
    ).toMatchObject({
      status: 'resolved',
      tenantId: 'tenant-a',
      domain: 'policy.example',
    });
  });

  it('resolves per-zone delivery from the recipient domain', () => {
    const perZoneRoute: IngestAddressRoute = {
      tenantId: 'tenant-b',
      domain: 'mail.example',
      ingestMode: 'per-zone',
      reportToken: '18191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f',
      active: true,
    };

    expect(
      resolveIngestAddress('reports@mail.example', 'reports.example', [
        centralRoute,
        perZoneRoute,
      ]),
    ).toEqual({
      status: 'resolved',
      tenantId: 'tenant-b',
      domain: 'mail.example',
      ingestMode: 'per-zone',
    });
  });

  it('rejects a syntactically invalid envelope recipient', () => {
    expect(
      resolveIngestAddress('bad local@reports.example', 'reports.example', [
        centralRoute,
      ]),
    ).toEqual({ status: 'invalid' });
  });

  it('rejects a central recipient whose token is not 48 hexadecimal characters', () => {
    const malformedRoute: IngestAddressRoute = {
      ...centralRoute,
      reportToken: 'not-a-token',
    };

    expect(
      resolveIngestAddress(
        'reports+not-a-token@reports.example',
        'reports.example',
        [malformedRoute],
      ),
    ).toEqual({ status: 'invalid' });
  });

  it('distinguishes a removed route from a token that was never known', () => {
    const removedRoute = { ...centralRoute, active: false };

    expect(
      resolveIngestAddress(`${token}@reports.example`, 'reports.example', [
        removedRoute,
      ]),
    ).toEqual({ status: 'removed' });
    expect(
      resolveIngestAddress(
        'ffffffffffffffffffffffffffffffffffffffffffffffff@reports.example',
        'reports.example',
        [removedRoute],
      ),
    ).toEqual({ status: 'unknown' });
  });
});
