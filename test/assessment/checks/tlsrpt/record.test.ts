import { describe, expect, it } from 'vitest';
import type { DnsResponse, Resolver } from '../../../../src/shared/resolver';
import tlsRptRecordCheck, {
  parseTlsRptRecord,
} from '../../../../src/assessment/checks/tlsrpt/record';

describe('TLS reporting record', () => {
  it('parses comma-separated mailto and HTTPS destinations', () => {
    const parsed = parseTlsRptRecord(
      'v=TLSRPTv1; rua=mailto:tls@example.test, https://reports.example.test/v1/tls; ',
    );

    expect(parsed.valid).toBe(true);
    expect(parsed.destinations).toEqual([
      { raw: 'mailto:tls@example.test', scheme: 'mailto' },
      {
        raw: 'https://reports.example.test/v1/tls',
        scheme: 'https',
      },
    ]);
    expect(parsed.errors).toEqual([]);
  });

  it('ignores syntactically valid extension fields', () => {
    const parsed = parseTlsRptRecord(
      'v=TLSRPTv1; future.flag=enabled; rua=mailto:tls@example.test',
    );

    expect(parsed.valid).toBe(true);
    expect(parsed.destinations).toEqual([
      { raw: 'mailto:tls@example.test', scheme: 'mailto' },
    ]);
  });

  it('reports invalid fields using their original record position', () => {
    const parsed = parseTlsRptRecord(
      'v=TLSRPTv1; malformed; rua=mailto:tls@example.test',
    );

    expect(parsed.errors).toContain('Field 2 is not a key/value pair.');
  });

  describe('TLS reporting record check', () => {
    it('retrieves and assesses a split TXT record', async () => {
      const resolver = resolverWith([
        '"v=TLSRPTv1; " "rua=mailto:tls@example.test,https://reports.example.test/v1/tls"',
      ]);

      const finding = await tlsRptRecordCheck.check.run({
        domain: 'mail.example.test',
        resolver,
      });

      expect(tlsRptRecordCheck.check.id).toBe('tls-reporting');
      expect(resolver.queries).toEqual(['_smtp._tls.mail.example.test']);
      expect(finding.status).toBe('pass');
      expect(finding.observed).toContain('mailto:tls@example.test');
      expect(finding.observed).toContain('https://reports.example.test/v1/tls');
      expect(finding.detail).toContain(
        'no external-destination authorisation mechanism',
      );
    });

    it.each([
      ['no version record', ['"unrelated TXT record"']],
      [
        'more than one version record',
        [
          '"v=TLSRPTv1; rua=mailto:first@example.test"',
          '"v=TLSRPTv1; rua=https://reports.example.test/tls"',
        ],
      ],
    ])(
      'reports TLS reporting as not implemented for %s',
      async (_, records) => {
        const finding = await tlsRptRecordCheck.check.run({
          domain: 'mail.example.test',
          resolver: resolverWith(records),
        });

        expect(finding.status).toBe('info');
        expect(finding.observed).toBe('TLS reporting is not implemented');
        expect(finding.detail).toContain(
          'no external-destination authorisation mechanism',
        );
      },
    );

    it('fails one selected record whose syntax is invalid', async () => {
      const finding = await tlsRptRecordCheck.check.run({
        domain: 'mail.example.test',
        resolver: resolverWith([
          '"v=TLSRPTv1; rua=http://reports.example.test"',
        ]),
      });

      expect(finding.status).toBe('fail');
      expect(finding.detail).toContain('invalid reporting URI');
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

  it.each([
    ['v=tlsrptv1; rua=mailto:tls@example.test', 'exact'],
    ['v=TLSRPTv1; future=enabled', 'required rua'],
    ['v=TLSRPTv1; rua=ftp://reports.example.test', 'reporting URI'],
    [
      'v=TLSRPTv1; invalid field=enabled; rua=mailto:tls@example.test',
      'extension field',
    ],
    [
      'v=TLSRPTv1; future=one=two; rua=mailto:tls@example.test',
      'extension field',
    ],
  ])('rejects grammar violation in %s', (record, expectedError) => {
    const parsed = parseTlsRptRecord(record);

    expect(parsed.valid).toBe(false);
    expect(parsed.errors.join(' ')).toContain(expectedError);
  });
});
