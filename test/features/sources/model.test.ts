import { describe, expect, it } from 'vitest';

import {
  assessForwarding,
  availableAsnFilters,
  classifySource,
  groupSourcesByAsn,
  presentOverrideReason,
  type SourceHistoryPoint,
  type SourceInventoryItem,
} from '../../../src/features/sources/model';

describe('source forwarding heuristic', () => {
  it('weights messages, shows corroborating signals, and never claims certainty', () => {
    const history = [
      historyPoint(1, 1, 80, 'pass', 'fail', 'forwarded'),
      historyPoint(2, 2, 20, 'pass', 'fail', null),
      historyPoint(3, 3, 10, 'fail', 'fail', null),
    ];

    expect(assessForwarding(history)).toEqual({
      label: 'likely-forwarded',
      confidence: 'high',
      signals: [
        '90.9% of evaluated failure traffic passed aligned DKIM while aligned SPF failed.',
        'The pattern recurred across 3 reporting periods.',
        'Receiver override reasons corroborated 80 messages in the forwarding pattern.',
        'Aggregate reports do not include message headers, so this classification is a heuristic rather than proof.',
      ],
      likelyForwardedMessages: 100,
      likelyUnauthorisedMessages: 10,
      evaluatedFailureMessages: 110,
      periodsObserved: 3,
    });
  });

  it('separates both-fail traffic and leaves mixed evidence inconclusive', () => {
    expect(
      assessForwarding([
        historyPoint(1, 1, 80, 'fail', 'fail', null),
        historyPoint(2, 2, 20, 'pass', 'fail', null),
      ]),
    ).toMatchObject({
      label: 'likely-unauthorised',
      confidence: 'medium',
      likelyForwardedMessages: 20,
      likelyUnauthorisedMessages: 80,
    });

    expect(
      assessForwarding([
        historyPoint(1, 1, 5, 'fail', 'fail', null),
        historyPoint(2, 2, 5, 'pass', 'fail', null),
      ]),
    ).toMatchObject({ label: 'inconclusive', confidence: 'low' });
  });

  it('renders unrecognised receiver override values verbatim', () => {
    expect(presentOverrideReason('arc', 'receiver-specific')).toEqual({
      value: 'arc',
      name: 'Unrecognised override: arc',
      meaning:
        'The receiver supplied this value. It is shown verbatim because unknown override values must not be hidden.',
      recognised: false,
      comment: 'receiver-specific',
    });
  });
});

describe('source ASN grouping and filtering', () => {
  const sources: readonly SourceInventoryItem[] = [
    source('192.0.2.1', 64_500, 'Example Network', 20),
    source('192.0.2.2', 64_500, 'Example Network', 30),
    source('2001:db8::1', 64_501, 'Second Network', 10),
    source('198.51.100.1', null, null, 5),
  ];

  it('offers each ASN plus an explicit unenriched filter', () => {
    expect(availableAsnFilters(sources)).toEqual([
      'all',
      64_500,
      64_501,
      'unenriched',
    ]);
  });

  it('groups by ASN, totals message volume, and filters interactively', () => {
    expect(groupSourcesByAsn(sources, 'all')).toMatchObject([
      {
        key: 'asn:64500',
        asn: 64_500,
        networkOperator: 'Example Network',
        messageCount: 50,
        sources: [{ ip: '192.0.2.2' }, { ip: '192.0.2.1' }],
      },
      { key: 'asn:64501', messageCount: 10 },
      { key: 'unenriched', messageCount: 5 },
    ]);
    expect(groupSourcesByAsn(sources, 64_501)).toHaveLength(1);
    expect(groupSourcesByAsn(sources, 'unenriched')[0]?.asn).toBeNull();
  });
});

describe('source classification', () => {
  it('keeps low-evidence traffic unknown and records the false-positive boundary', () => {
    expect(
      classifySource({
        forwarding: {
          label: 'inconclusive',
          confidence: 'low',
          signals: ['No reliable forwarding pattern.'],
          likelyForwardedMessages: 0,
          likelyUnauthorisedMessages: 2,
          evaluatedFailureMessages: 2,
          periodsObserved: 1,
        },
        fcrdnsOk: null,
        knownForwarder: false,
        operatorOverride: null,
      }),
    ).toEqual({
      classification: 'unknown',
      confidence: 'low',
      signals: [
        'No reliable forwarding pattern.',
        'Unknown is retained because sparse authentication failures can be forwarding, backscatter, or misconfiguration.',
      ],
      inferred: true,
      falsePositiveRisk:
        'Do not treat an isolated authentication failure or a missing PTR as evidence of malicious traffic.',
    });
  });

  it('makes a persisted operator override win over inference', () => {
    expect(
      classifySource({
        forwarding: {
          label: 'likely-unauthorised',
          confidence: 'medium',
          signals: ['Both aligned mechanisms failed.'],
          likelyForwardedMessages: 0,
          likelyUnauthorisedMessages: 90,
          evaluatedFailureMessages: 100,
          periodsObserved: 2,
        },
        fcrdnsOk: false,
        knownForwarder: false,
        operatorOverride: 'forwarder',
      }),
    ).toMatchObject({
      classification: 'forwarder',
      confidence: 'high',
      inferred: false,
    });
  });

  it('downgrades a known-forwarder classification when current evidence contradicts it', () => {
    expect(
      classifySource({
        forwarding: {
          label: 'likely-unauthorised',
          confidence: 'medium',
          signals: ['Most evaluated traffic failed both aligned mechanisms.'],
          likelyForwardedMessages: 0,
          likelyUnauthorisedMessages: 90,
          evaluatedFailureMessages: 100,
          periodsObserved: 2,
        },
        fcrdnsOk: false,
        knownForwarder: true,
        operatorOverride: null,
      }),
    ).toMatchObject({
      classification: 'forwarder',
      confidence: 'low',
      signals: [
        'Known forwarding infrastructure is recorded, but current authentication evidence contradicts that classification.',
        'Most evaluated traffic failed both aligned mechanisms.',
      ],
    });
  });

  it('does not describe absent failure evidence as sparse failures', () => {
    expect(
      classifySource({
        forwarding: assessForwarding([]),
        fcrdnsOk: null,
        knownForwarder: false,
        operatorOverride: null,
      }).signals,
    ).toEqual([
      'No evaluated authentication failures were present in the retained detail window.',
      'Aggregate reports do not include message headers, so this classification is a heuristic rather than proof.',
      'Unknown is retained because no evaluated authentication failures were available to classify this source.',
    ]);
  });
});

function historyPoint(
  rowId: number,
  period: number,
  messageCount: number,
  dkimEvaluated: string,
  spfEvaluated: string,
  override: string | null,
): SourceHistoryPoint {
  return {
    rowId,
    reportId: rowId,
    policyDomain: 'example.invalid',
    periodStart: period,
    periodEnd: period + 1,
    messageCount,
    disposition: 'none',
    dkimEvaluated,
    spfEvaluated,
    dkimAuthResults: [],
    spfAuthResults: [],
    overrideReasons:
      override === null ? [] : [presentOverrideReason(override, null)],
  };
}

function source(
  ip: string,
  asn: number | null,
  networkOperator: string | null,
  messageCount: number,
): SourceInventoryItem {
  return {
    ip,
    ptr: null,
    fcrdnsOk: null,
    asn,
    networkOperator,
    providerKey: null,
    automaticClassification: null,
    firstSeen: '2026-08-01T00:00:00.000Z',
    lastSeen: '2026-08-18T00:00:00.000Z',
    messageCount,
  };
}
