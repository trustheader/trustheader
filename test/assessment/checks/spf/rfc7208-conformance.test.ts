/*
 * Adapted from the OpenSPF RFC 7208 test suite, release 2014.04.
 * Copyright (c) 2006-2008 Stuart D Gathman, 2007-2008 Julian Mehnle,
 * and 2014 Scott Kitterman. Licensed under BSD-3-Clause; the complete
 * notice is recorded in docs/testing/spf-rfc7208-conformance.md.
 *
 * Inputs use RFC 5737/RFC 3849 documentation addresses. The adaptation
 * retains case identities and the conformance property, not live addresses.
 */

import { describe, expect, it } from 'vitest';

import {
  analyzeSpf,
  type SpfAssessmentContext,
} from '../../../../src/assessment/checks/spf/analyzer';
import { parseSpfRecord } from '../../../../src/assessment/checks/spf/parser';
import type {
  DnsResponse,
  RecordType,
  Resolver,
} from '../../../../src/shared/resolver';

type RecordState = Awaited<ReturnType<typeof analyzeSpf>>['recordState'];

interface Fixture {
  readonly data?: readonly string[];
  readonly error?: boolean;
  readonly status?: number;
}

const typeCodes: Partial<Record<RecordType, number>> = {
  A: 1,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SPF: 99,
};

class CorpusResolver implements Resolver {
  constructor(private readonly fixtures: Readonly<Record<string, Fixture>>) {}

  query(name: string, type: RecordType): Promise<DnsResponse> {
    const key = `${name.toLowerCase().replace(/\.$/, '')}|${type}`;
    const fixture = this.fixtures[key] ?? {};
    if (fixture.error === true) return Promise.reject(new Error('DNS timeout'));
    return Promise.resolve({
      transport: 'json',
      resolver: 'primary',
      message: {
        Status: fixture.status ?? 0,
        ...(fixture.data === undefined
          ? {}
          : {
              Answer: fixture.data.map((data) => ({
                name: `${name.replace(/\.$/, '')}.`,
                type: typeCodes[type] ?? 0,
                TTL: 300,
                data,
              })),
            }),
      },
    });
  }
}

function txt(...chunks: readonly string[]): string {
  return chunks.map((chunk) => JSON.stringify(chunk)).join(' ');
}

const CONTROL_CHARACTER_POLICY = '"v=spf1 a:ctrl.example.com\u000bptr -all"';

function context(
  domain: string,
  fixtures: Readonly<Record<string, Fixture>>,
  observedSourceIps: readonly string[] = [],
): SpfAssessmentContext {
  return {
    domain,
    resolver: new CorpusResolver(fixtures),
    observedSourceIps,
  };
}

const validGrammarCases = [
  [
    'modifier-charset-good',
    'v=spf1 moo.cow-far_out=man:dog/cat ip4:192.0.2.1 -all',
  ],
  ['all-neutral', 'v=spf1 ?all'],
  ['all-double', 'v=spf1 all -all'],
  ['a-cidr6', 'v=spf1 a//33 -all'],
  ['a-dual-cidr-ip4-match', 'v=spf1 a/24//64 -all'],
  ['a-dual-cidr-ip6-match', 'v=spf1 a/24//64 -all'],
  ['a-dual-cidr-ip4-default', 'v=spf1 a//64 -all'],
  ['a-dual-cidr-ip6-default', 'v=spf1 a/24 -all'],
  ['a-dash-in-toplabel', 'v=spf1 a:foo.example.xn--zckzah -all'],
  ['mx-cidr6', 'v=spf1 mx//33 -all'],
  ['mx-cidr4-0', 'v=spf1 mx/0 -all'],
  ['mx-cidr4-0-ip6', 'v=spf1 mx/0 -all'],
  ['mx-cidr6-0-ip4', 'v=spf1 mx//0 -all'],
  ['mx-cidr6-0-ip4mapped', 'v=spf1 mx//0 -all'],
  ['mx-cidr6-0-ip6', 'v=spf1 mx//0 -all'],
  ['mx-cidr6-0-nxdomain', 'v=spf1 mx//0 -all'],
  ['cidr4-0', 'v=spf1 ip4:192.0.2.1/0 -all'],
  ['cidr4-32', 'v=spf1 ip4:192.0.2.1/32 -all'],
  ['cidr6-0-ip4', 'v=spf1 ip6:::192.0.2.1/0'],
  ['cidr6-ip4', 'v=spf1 ip6:::192.0.2.1/0'],
  ['cidr6-0', 'v=spf1 ip6:::192.0.2.1/0'],
  ['cidr6-33', 'v=spf1 ip6:CAFE:BABE:8000::/33'],
  ['cidr6-33-ip4', 'v=spf1 ip6:CAFE:BABE:8000::/33'],
  ['default-modifier-obsolete', 'v=spf1 default=pass'],
  ['default-modifier-obsolete2', 'v=spf1 default=+'],
  ['redirect-implicit', 'v=spf1 redirect=testimplicit.example.com'],
  ['trailing-dot-domain', 'v=spf1 redirect=%{d}.d.spf.example.com.'],
  [
    'macro-mania-in-domain',
    'v=spf1 a:macro%%percent%_%_space%-url-space.example.com -all',
  ],
  ['upper-macro', 'v=spf1 -all exp=msg8.%{D2}'],
  ['macro-reverse-split-on-dash', 'v=spf1 exists:%{i}.%{l2r-}.user.%{d2}'],
  ['macro-multiple-delimiters', 'v=spf1 exists:%{l2r+-}.user.%{d2}'],
  ['a-colon-domain', 'v=spf1 a:foo:bar/baz.example.com'],
  ['a-colon-domain-ip4mapped', 'v=spf1 a:foo:bar/baz.example.com'],
  ['mx-colon-domain', 'v=spf1 mx:foo:bar/baz.example.com'],
  ['mx-colon-domain-ip4mapped', 'v=spf1 mx:foo:bar/baz.example.com'],
] as const;

const invalidGrammarCases = [
  ['detect-errors-anywhere', 'v=spf1 ip4:192.0.2.1 -all moo'],
  [
    'modifier-charset-bad1',
    'v=spf1 moo.cow/far_out=man:dog/cat ip4:192.0.2.1 -all',
  ],
  [
    'modifier-charset-bad2',
    'v=spf1 moo.cow:far_out=man:dog/cat ip4:192.0.2.1 -all',
  ],
  ['redirect-is-modifier', 'v=spf1 ip4:192.0.2.1 redirect:t2.example.com'],
  ['invalid-domain', 'v=spf1 a:foo-bar -all'],
  ['all-dot', 'v=spf1 -all.'],
  ['all-arg', 'v=spf1 -all:foobar'],
  ['all-cidr', 'v=spf1 -all/8'],
  ['ptr-cidr', 'v=spf1 ptr/0 -all'],
  ['ptr-empty-domain', 'v=spf1 ptr:'],
  ['a-bad-cidr4', 'v=spf1 a/33 -all'],
  ['a-bad-cidr6', 'v=spf1 a//129 -all'],
  ['a-dual-cidr-ip4-err', 'v=spf1 a/24/64 -all'],
  ['a-bad-domain', 'v=spf1 a:example.com:8080'],
  ['a-null', 'v=spf1 a:foo.example.com\u0000'],
  ['a-bad-toplabel', 'v=spf1 a:example.-com'],
  ['a-only-toplabel', 'v=spf1 a:museum'],
  ['a-only-toplabel-trailing-dot', 'v=spf1 a:museum.'],
  ['a-empty-domain', 'v=spf1 a:'],
  ['include-syntax-error', 'v=spf1 include +all'],
  ['include-cidr', 'v=spf1 include:ip5.example.com/24 -all'],
  ['include-empty-domain', 'v=spf1 include: -all'],
  ['mx-bad-cidr4', 'v=spf1 mx/33 -all'],
  ['mx-bad-cidr6', 'v=spf1 mx//129 -all'],
  ['mx-bad-domain', 'v=spf1 mx:example.com:8080'],
  ['mx-null', 'v=spf1 mx:foo.example.com\u0000'],
  ['mx-bad-toplab', 'v=spf1 mx:example.-com'],
  ['mx-empty-domain', 'v=spf1 mx: -all'],
  ['exists-empty-domain', 'v=spf1 exists:'],
  ['exists-implicit', 'v=spf1 exists'],
  ['exists-cidr', 'v=spf1 exists:mail.example.com/24'],
  ['cidr4-33', 'v=spf1 ip4:192.0.2.1/33 -all'],
  ['cidr4-032', 'v=spf1 ip4:192.0.2.1/032 -all'],
  ['bare-ip4', 'v=spf1 ip4'],
  ['bad-ip4-port', 'v=spf1 ip4:192.0.2.1:8080'],
  ['bad-ip4-short', 'v=spf1 ip4:192.0.2'],
  ['ip4-dual-cidr', 'v=spf1 ip4:192.0.2.1//32'],
  ['bare-ip6', 'v=spf1 -all ip6'],
  ['cidr6-129', 'v=spf1 ip6:::192.0.2.1/129'],
  ['cidr6-bad', 'v=spf1 ip6:::192.0.2.1//33'],
  ['ip6-bad1', 'v=spf1 ip6::CAFE::BABE'],
  ['redirect-syntax-error', 'v=spf1 redirect=-all ?all'],
  ['invalid-modifier', 'v=spf1 1up=foo'],
  ['empty-modifier-name', 'v=spf1 =all'],
  ['exp-empty-domain', 'v=spf1 exp= -all'],
  ['exp-syntax-error', 'v=spf1 exp=-all'],
  ['exp-twice', 'v=spf1 exp=e13msg.example.com -all exp=e11msg.example.com'],
  ['redirect-empty-domain', 'v=spf1 ?all redirect='],
  [
    'redirect-twice',
    'v=spf1 redirect=e12.example.com -all redirect=e12.example.com',
  ],
  ['unknown-modifier-syntax', 'v=spf1 -all foo=%abc'],
  ['invalid-macro-char', 'v=spf1 -exists:%(ir).sbl.example.com ?all'],
  [
    'invalid-embedded-macro-char',
    'v=spf1 exists:foo%(ir).sbl.example.com ?all',
  ],
  ['invalid-trailing-macro-char', 'v=spf1 exists:foo%.sbl.example.com ?all'],
  ['undef-macro', 'v=spf1 a:%{a}.example.com -all'],
  ['a-numeric', 'v=spf1 a:111.222.33.44'],
  ['a-numeric-toplabel', 'v=spf1 a:abc.123'],
  ['mx-numeric-top-label', 'v=spf1 mx:abc.123'],
  ['exp-only-macro-char', 'v=spf1 -all exp=%{r}.example.com'],
] as const;

describe('OpenSPF RFC 7208 release 2014.04 grammar subset', () => {
  it.each(validGrammarCases)(
    '%s accepts the published valid grammar',
    (_id, record) => {
      expect(parseSpfRecord(record).ok).toBe(true);
    },
  );

  it.each(invalidGrammarCases)(
    '%s rejects the published invalid grammar',
    (_id, record) => {
      expect(parseSpfRecord(record).ok).toBe(false);
    },
  );
});

interface RetrievalCase {
  readonly id: string;
  readonly domain: string;
  readonly fixtures: Readonly<Record<string, Fixture>>;
  readonly state: RecordState;
  readonly legacy: boolean;
}

const retrievalCases: readonly RetrievalCase[] = [
  {
    id: 'non-ascii-policy',
    domain: 'hosed.example.com',
    fixtures: {
      'hosed.example.com|TXT': {
        data: [txt('v=spf1 a:\u00ef\u00bb\u00bfgarbage.example.net -all')],
      },
    },
    state: 'malformed',
    legacy: false,
  },
  {
    id: 'non-ascii-mech',
    domain: 'hosed2.example.com',
    fixtures: {
      'hosed2.example.com|TXT': {
        data: [txt('v=spf1 \u0080a:example.net -all')],
      },
    },
    state: 'malformed',
    legacy: false,
  },
  {
    id: 'non-ascii-result',
    domain: 'hosed3.example.com',
    fixtures: {
      'hosed3.example.com|TXT': {
        data: [txt('v=spf1 a:example.net \u0096all')],
      },
    },
    state: 'malformed',
    legacy: false,
  },
  {
    id: 'non-ascii-non-spf',
    domain: 'nothosed.example.com',
    fixtures: {
      'nothosed.example.com|TXT': {
        data: [txt('v=spf1 a:example.net -all'), txt('\u0096')],
      },
    },
    state: 'valid',
    legacy: false,
  },
  {
    id: 'control-char-policy',
    domain: 'ctrl.example.com',
    fixtures: {
      'ctrl.example.com|TXT': {
        data: [CONTROL_CHARACTER_POLICY],
      },
    },
    state: 'malformed',
    legacy: false,
  },
  {
    id: 'two-spaces',
    domain: 'fine.example.com',
    fixtures: { 'fine.example.com|TXT': { data: [txt('v=spf1 a  -all')] } },
    state: 'valid',
    legacy: false,
  },
  {
    id: 'both',
    domain: 'both.example.com',
    fixtures: {
      'both.example.com|TXT': { data: [txt('v=spf1 -all')] },
      'both.example.com|SPF': { data: [txt('v=spf1 -all')] },
    },
    state: 'valid',
    legacy: true,
  },
  {
    id: 'txtonly',
    domain: 'txtonly.example.com',
    fixtures: { 'txtonly.example.com|TXT': { data: [txt('v=spf1 -all')] } },
    state: 'valid',
    legacy: false,
  },
  {
    id: 'spfonly',
    domain: 'spfonly.example.com',
    fixtures: { 'spfonly.example.com|SPF': { data: [txt('v=spf1 -all')] } },
    state: 'absent',
    legacy: true,
  },
  {
    id: 'spftimeout',
    domain: 'spftimeout.example.com',
    fixtures: {
      'spftimeout.example.com|TXT': { data: [txt('v=spf1 -all')] },
      'spftimeout.example.com|SPF': { error: true },
    },
    state: 'valid',
    legacy: false,
  },
  {
    id: 'txttimeout',
    domain: 'txttimeout.example.com',
    fixtures: {
      'txttimeout.example.com|TXT': { error: true },
      'txttimeout.example.com|SPF': { data: [txt('v=spf1 -all')] },
    },
    state: 'dns-error',
    legacy: false,
  },
  {
    id: 'nospftxttimeout',
    domain: 'nospftxttimeout.example.com',
    fixtures: { 'nospftxttimeout.example.com|TXT': { error: true } },
    state: 'dns-error',
    legacy: false,
  },
  {
    id: 'alltimeout',
    domain: 'alltimeout.example.com',
    fixtures: {
      'alltimeout.example.com|TXT': { error: true },
      'alltimeout.example.com|SPF': { error: true },
    },
    state: 'dns-error',
    legacy: false,
  },
  {
    id: 'nospace1',
    domain: 'example2.com',
    fixtures: { 'example2.com|TXT': { data: [txt('v=spf1', 'mx')] } },
    state: 'absent',
    legacy: false,
  },
  {
    id: 'empty',
    domain: 'example1.com',
    fixtures: { 'example1.com|TXT': { data: [txt('v=spf1')] } },
    state: 'valid',
    legacy: false,
  },
  {
    id: 'nospace2',
    domain: 'example3.com',
    fixtures: {
      'example3.com|TXT': { data: [txt('v=spf10'), txt('v=spf1 mx')] },
    },
    state: 'valid',
    legacy: false,
  },
  {
    id: 'spfoverride',
    domain: 'example4.com',
    fixtures: {
      'example4.com|TXT': { data: [txt('v=spf1 -all')] },
      'example4.com|SPF': { data: [txt('v=spf1 +all')] },
    },
    state: 'valid',
    legacy: true,
  },
  {
    id: 'multitxt1',
    domain: 'example5.com',
    fixtures: {
      'example5.com|TXT': { data: [txt('v=spf1 -all'), txt('v=spf1 +all')] },
    },
    state: 'multiple',
    legacy: false,
  },
  {
    id: 'multitxt2',
    domain: 'example6.com',
    fixtures: {
      'example6.com|TXT': { data: [txt('v=spf1 -all'), txt('V=sPf1 +all')] },
    },
    state: 'multiple',
    legacy: false,
  },
  {
    id: 'multispf1',
    domain: 'example7.com',
    fixtures: {
      'example7.com|TXT': { data: [txt('v=spf1 -all'), txt('v=spf1 -all')] },
    },
    state: 'multiple',
    legacy: false,
  },
  {
    id: 'multispf2',
    domain: 'example8.com',
    fixtures: {
      'example8.com|TXT': { data: [txt('v=spf1 +all')] },
      'example8.com|SPF': { data: [txt('V=spf1 -all'), txt('v=spf1 -all')] },
    },
    state: 'valid',
    legacy: true,
  },
  {
    id: 'nospf',
    domain: 'mail.example1.com',
    fixtures: {},
    state: 'absent',
    legacy: false,
  },
  {
    id: 'case-insensitive',
    domain: 'example9.com',
    fixtures: { 'example9.com|TXT': { data: [txt('v=SpF1 ~all')] } },
    state: 'valid',
    legacy: false,
  },
];

describe('OpenSPF RFC 7208 release 2014.04 retrieval and selection subset', () => {
  it('uses an actual vertical tab in the control-character fixture', () => {
    expect(CONTROL_CHARACTER_POLICY).toContain(String.fromCharCode(0x0b));
    expect(CONTROL_CHARACTER_POLICY).not.toContain('\\u000b');
  });

  it.each(retrievalCases)(
    '$id maps published selection semantics',
    async (testCase) => {
      const analysis = await analyzeSpf(
        context(testCase.domain, testCase.fixtures),
      );
      expect(analysis.recordState).toBe(testCase.state);
      expect(analysis.legacySpfRr).toBe(testCase.legacy);
    },
  );
});

describe('OpenSPF RFC 7208 release 2014.04 processing-limit subset', () => {
  it.each([
    ['mech-at-limit', 10, false],
    ['mech-over-limit', 11, true],
  ] as const)(
    '%s counts the published mechanism boundary',
    async (_id, count, exceeded) => {
      const terms = Array.from(
        { length: count },
        (_, index) => `a:h${String(index)}.example.test`,
      ).join(' ');
      const analysis = await analyzeSpf(
        context('sender.example.test', {
          'sender.example.test|TXT': { data: [txt(`v=spf1 ${terms} -all`)] },
        }),
      );
      expect(analysis.lookupCount).toBe(count);
      expect(analysis.lookupLimitExceeded).toBe(exceeded);
    },
  );

  it.each([
    ['include-at-limit', 10, false],
    ['include-over-limit', 11, true],
  ] as const)(
    '%s counts the published recursive include boundary',
    async (_id, count, exceeded) => {
      const fixtures: Record<string, Fixture> = {};
      for (let index = 0; index <= count; index += 1) {
        const domain = `i${String(index)}.example.test`;
        fixtures[`${domain}|TXT`] = {
          data: [
            txt(
              index === count
                ? 'v=spf1 -all'
                : `v=spf1 include:i${String(index + 1)}.example.test -all`,
            ),
          ],
        };
      }
      const analysis = await analyzeSpf(context('i0.example.test', fixtures));
      expect(analysis.lookupCount).toBe(count);
      expect(analysis.lookupLimitExceeded).toBe(exceeded);
    },
  );

  it.each([
    ['void-at-limit', 2, false],
    ['void-over-limit', 3, true],
  ] as const)(
    '%s counts the published void-lookup boundary',
    async (_id, count, exceeded) => {
      const terms = Array.from(
        { length: count },
        (_, index) => `exists:void${String(index)}.example.test`,
      ).join(' ');
      const analysis = await analyzeSpf(
        context('sender.example.test', {
          'sender.example.test|TXT': { data: [txt(`v=spf1 ${terms} ?all`)] },
        }),
      );
      expect(analysis.voidLookupCount).toBe(count);
      expect(analysis.voidLookupLimitExceeded).toBe(exceeded);
    },
  );

  it('mx-limit applies the published ten-address-record ceiling', async () => {
    const mx = Array.from(
      { length: 11 },
      (_, index) => `10 mx${String(index)}.example.test`,
    );
    const analysis = await analyzeSpf(
      context('sender.example.test', {
        'sender.example.test|TXT': { data: [txt('v=spf1 mx -all')] },
        'sender.example.test|MX': { data: mx },
      }),
    );
    expect(analysis.mxAddressLimitExceeded).toBe(true);
  });

  it('ptr-limit applies the published ten-name ceiling', async () => {
    const names = Array.from(
      { length: 11 },
      (_, index) => `ptr${String(index)}.example.test`,
    );
    const analysis = await analyzeSpf(
      context(
        'sender.example.test',
        {
          'sender.example.test|TXT': { data: [txt('v=spf1 ptr -all')] },
          '1.2.0.192.in-addr.arpa|PTR': { data: names },
        },
        ['192.0.2.1'],
      ),
    );
    expect(analysis.ptrAddressLimitStatus).toBe('exceeded');
  });

  it('false-a-limit does not apply the MX/PTR secondary ceiling to A answers', async () => {
    const addresses = Array.from(
      { length: 11 },
      (_, index) => `192.0.2.${String(index + 1)}`,
    );
    const analysis = await analyzeSpf(
      context('sender.example.test', {
        'sender.example.test|TXT': { data: [txt('v=spf1 a -all')] },
        'sender.example.test|A': { data: addresses },
      }),
    );
    expect(analysis.mxAddressLimitExceeded).toBe(false);
    expect(analysis.ptrAddressLimitStatus).toBe('within-limit');
  });

  it.each([
    ['redirect-loop', 'v=spf1 redirect=sender.example.test'],
    ['include-loop', 'v=spf1 include:sender.example.test -all'],
  ] as const)(
    '%s reports the published recursive cycle',
    async (_id, record) => {
      const analysis = await analyzeSpf(
        context('sender.example.test', {
          'sender.example.test|TXT': { data: [txt(record)] },
        }),
      );
      expect(analysis.recursionLoop).toBe(true);
    },
  );
});
