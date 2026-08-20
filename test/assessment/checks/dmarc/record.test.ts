import { describe, expect, it } from 'vitest';
import type { DnsResponse, Resolver } from '../../../../src/shared/resolver';
import recordCheck, {
  assessDmarcRecords,
  isBasicDmarcRecord,
  normalizeDomain,
  parseDmarcRecord,
  policyStrength,
} from '../../../../src/assessment/checks/dmarc/record';

describe('DMARC record parsing', () => {
  it('parses every current-generation tag and the obsolete URI size syntax', () => {
    const parsed = parseDmarcRecord(
      'v=DMARC1; p=reject; sp=quarantine; np=none; psd=n; adkim=s; aspf=r; t=n; fo=1:d:s; rua=mailto:aggregate@reports.example!10m; ruf=mailto:failure@reports.example',
    );

    expect(parsed.valid).toBe(true);
    expect(parsed.generation).toBe('current');
    expect(parsed.tags).toMatchObject({
      v: 'DMARC1',
      p: 'reject',
      sp: 'quarantine',
      np: 'none',
      psd: 'n',
      adkim: 's',
      aspf: 'r',
      pct: null,
      t: 'n',
      fo: ['1', 'd', 's'],
      rf: null,
      ri: null,
    });
    expect(parsed.tags.rua).toEqual([
      {
        raw: 'mailto:aggregate@reports.example!10m',
        uri: 'mailto:aggregate@reports.example',
        destinationDomain: 'reports.example',
        legacySizeLimit: '10m',
      },
    ]);
    expect(parsed.warnings.join(' ')).toContain('obsolete report-size');
  });

  it('parses every legacy-only tag without treating it as current syntax', () => {
    const parsed = parseDmarcRecord(
      'v=DMARC1; p=quarantine; sp=reject; adkim=r; aspf=s; pct=25; fo=0:d; rua=mailto:aggregate@reports.example; ruf=mailto:failure@reports.example; rf=afrf; ri=3600',
    );

    expect(parsed.valid).toBe(true);
    expect(parsed.generation).toBe('legacy');
    expect(parsed.tags.pct).toBe(25);
    expect(parsed.tags.rf).toEqual(['afrf']);
    expect(parsed.tags.ri).toBe(3600);
    expect(parsed.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('pct tag is legacy'),
        expect.stringContaining('rf tag is legacy'),
        expect.stringContaining('ri tag is legacy'),
      ]),
    );
  });

  it('flags mixed generations and malformed or ambiguous values', () => {
    const mixed = parseDmarcRecord(
      'v=DMARC1; p=reject; np=reject; pct=50; rua=mailto:a@reports.example',
    );
    const malformed = parseDmarcRecord(
      'p=reject; v=dmarc1; sp=invalid; pct=101; t=maybe; fo=0:1:d:d; rua=mailto:not-a-mailbox; ri=4294967296',
    );

    expect(mixed.generation).toBe('mixed');
    expect(mixed.valid).toBe(false);
    expect(mixed.errors).toContain(
      'The record mixes current-only and legacy-only tags.',
    );
    expect(malformed.valid).toBe(false);
    expect(malformed.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('first tag'),
        expect.stringContaining('sp has invalid policy'),
        expect.stringContaining('pct must be between'),
        expect.stringContaining('t has invalid value'),
        expect.stringContaining('fo contains invalid'),
        expect.stringContaining('mailto URI without a valid domain'),
        expect.stringContaining('ri must be between'),
      ]),
    );
  });

  it('distinguishes common records and applies current p=none fallback only with rua', () => {
    const withRua = parseDmarcRecord(
      'v=DMARC1; rua=mailto:aggregate@reports.example',
    );
    const withoutRua = parseDmarcRecord('v=DMARC1; adkim=r');

    expect(withRua.generation).toBe('common');
    expect(withRua.valid).toBe(true);
    expect(withRua.effectivePolicy).toBe('none');
    expect(withoutRua.valid).toBe(false);
    expect(withoutRua.effectivePolicy).toBeNull();
  });

  it('calculates both existing and non-existent subdomain fallback chains', () => {
    const explicit = parseDmarcRecord(
      'v=DMARC1; p=reject; sp=quarantine; np=none; rua=mailto:a@reports.example',
    );
    const npFallsBackToSp = parseDmarcRecord(
      'v=DMARC1; p=reject; sp=quarantine; rua=mailto:a@reports.example',
    );
    const bothFallBackToP = parseDmarcRecord(
      'v=DMARC1; p=reject; rua=mailto:a@reports.example',
    );

    expect(explicit.existingSubdomainPolicy).toBe('quarantine');
    expect(explicit.nonExistentSubdomainPolicy).toBe('none');
    expect(npFallsBackToSp.nonExistentSubdomainPolicy).toBe('quarantine');
    expect(bothFallBackToP.existingSubdomainPolicy).toBe('reject');
    expect(bothFallBackToP.nonExistentSubdomainPolicy).toBe('reject');
  });

  it('assesses policy strength and reports absent aggregate reporting', () => {
    const none = assessDmarcRecords(['v=DMARC1; p=none']);
    const quarantine = assessDmarcRecords([
      'v=DMARC1; p=quarantine; rua=mailto:a@reports.example',
    ]);
    const reject = assessDmarcRecords([
      'v=DMARC1; p=reject; rua=mailto:a@reports.example',
    ]);

    expect(policyStrength(none.records[0]?.effectivePolicy ?? null)).toBe(0);
    expect(policyStrength(quarantine.records[0]?.effectivePolicy ?? null)).toBe(
      1,
    );
    expect(policyStrength(reject.records[0]?.effectivePolicy ?? null)).toBe(2);
    expect(none.findings.join(' ')).toContain(
      'reporting and selector discovery',
    );
  });

  it('flags multiple policy records instead of selecting one', () => {
    const assessment = assessDmarcRecords([
      'v=DMARC1; p=reject',
      'unrelated text',
      'v=DMARC1; p=none',
    ]);

    expect(assessment.status).toBe('multiple');
    expect(assessment.records).toHaveLength(2);
    expect(assessment.findings[0]).toContain('all are discarded');
  });

  it('requires an exact first version tag for authorization records', () => {
    expect(isBasicDmarcRecord('v=DMARC1;')).toBe(true);
    expect(isBasicDmarcRecord('v=DMARC1; rua=mailto:a@reports.example')).toBe(
      true,
    );
    expect(isBasicDmarcRecord('p=none; v=DMARC1')).toBe(false);
    expect(isBasicDmarcRecord('v=dmarc1;')).toBe(false);
    expect(isBasicDmarcRecord('v=DMARC1;;')).toBe(false);
  });

  it('normalizes IDNs without accepting URL syntax as a DNS domain', () => {
    expect(normalizeDomain('BÜCHER.example.')).toBe('xn--bcher-kva.example');
    expect(normalizeDomain('user@host.example')).toBeNull();
    expect(normalizeDomain('host.example/path')).toBeNull();
  });
});

describe('DMARC policy check plugin', () => {
  it('uses the permanent check ID and canonical resolver', async () => {
    const resolver = resolverWith([
      '"v=DMARC1; p=reject; " "sp=reject; np=reject; rua=mailto:a@reports.example"',
    ]);

    const finding = await recordCheck.check.run({
      domain: 'mail.example',
      resolver,
    });

    expect(recordCheck.check.id).toBe('dmarc-policy');
    expect(recordCheck.prerequisites).toEqual([]);
    expect(resolver.queries).toEqual(['_dmarc.mail.example']);
    expect(finding.status).toBe('pass');
  });

  it('never passes when aggregate reporting is absent', async () => {
    const resolver = resolverWith(['"v=DMARC1; p=reject; sp=reject"']);

    const finding = await recordCheck.check.run({
      domain: 'mail.example',
      resolver,
    });

    expect(finding.status).toBe('warn');
    expect(finding.detail).toContain('reporting and selector discovery');
  });

  it('passes a strong common-generation policy but warns for current test mode', async () => {
    const common = await recordCheck.check.run({
      domain: 'mail.example',
      resolver: resolverWith([
        '"v=DMARC1; p=reject; sp=reject; rua=mailto:a@reports.example"',
      ]),
    });
    const testing = await recordCheck.check.run({
      domain: 'mail.example',
      resolver: resolverWith([
        '"v=DMARC1; p=reject; sp=reject; np=reject; t=y; rua=mailto:a@reports.example"',
      ]),
    });

    expect(common.status).toBe('pass');
    expect(testing.status).toBe('warn');
    expect(testing.detail).toContain('test mode reduces');
  });

  it('does not penalise omission of failure reporting', async () => {
    const finding = await recordCheck.check.run({
      domain: 'mail.example',
      resolver: resolverWith([
        '"v=DMARC1; p=reject; sp=reject; rua=mailto:aggregate@reports.example"',
      ]),
    });

    expect(finding.status).toBe('pass');
    expect(finding.detail).not.toContain('ruf');
    expect(finding.detail).not.toContain('failure report');
  });

  it('returns skipped for missing runtime inputs and error for inconclusive DNS', async () => {
    const skipped = await recordCheck.check.run(null);
    const errored = await recordCheck.check.run({
      domain: 'mail.example',
      resolver: {
        query(): Promise<DnsResponse> {
          return Promise.resolve({
            transport: 'json',
            resolver: 'primary',
            message: { Status: 2, Answer: [] },
          });
        },
      },
    });

    expect(skipped.status).toBe('skipped');
    expect(errored.status).toBe('error');
    expect(errored.detail).not.toContain('No DMARC');
  });
});

function resolverWith(records: readonly string[]): Resolver & {
  queries: string[];
} {
  return {
    queries: [],
    query(name): Promise<DnsResponse> {
      this.queries.push(name);
      return Promise.resolve({
        transport: 'json',
        resolver: 'primary',
        message: {
          Status: 0,
          Answer: records.map((data) => ({
            name,
            type: 16,
            TTL: 300,
            data,
          })),
        },
      });
    },
  };
}
