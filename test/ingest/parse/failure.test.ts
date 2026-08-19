import { describe, expect, it } from 'vitest';

import { parseFailureReport } from '../../../src/ingest/parse/failure';

const MINIMAL_REPORT = [
  'MIME-Version: 1.0',
  'Content-Type: multipart/report; report-type=feedback-report; boundary="arf"',
  '',
  '--arf',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'A synthetic failure report.',
  '--arf',
  'Content-Type: message/feedback-report',
  '',
  'Feedback-Type: auth-failure',
  'User-Agent: report-generator/1.0',
  'Version: 1',
  'Auth-Failure: dmarc',
  'Identity-Alignment: dkim',
  '--arf',
  'Content-Type: text/rfc822-headers',
  '',
  'From: sender@example.invalid',
  'To: recipient@example.invalid',
  'Subject: synthetic message',
  '--arf--',
  '',
].join('\r\n');

const FULL_REPORT = [
  'MIME-Version: 1.0',
  'Content-Type: multipart/report; boundary="full-arf"; report-type=feedback-report',
  '',
  '--full-arf',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Human diagnostic text.',
  '--full-arf',
  'Content-Type: message/feedback-report',
  '',
  'Feedback-Type: AUTH-FAILURE',
  'User-Agent: report-generator/2.4',
  'Version: 1',
  'Original-Envelope-Id: envelope-001',
  'Original-Mail-From: sender@example.invalid',
  'Arrival-Date: Tue, 19 Jul 2022 00:57:48 +0000',
  'Reporting-MTA: dns; mx.example.invalid',
  'Source-IP: 2001:0DB8:0:0:0:0:0:1',
  'Source-Port: 44321',
  'Incidents: 3',
  'Authentication-Results: mx.example.invalid; dkim=fail header.d=example.invalid',
  'Authentication-Results: mx.example.invalid; spf=fail smtp.mailfrom=example.invalid',
  'Original-Rcpt-To: first@example.invalid',
  'Original-Rcpt-To: second@example.invalid',
  'Reported-Domain: example.invalid',
  'Reported-URI: https://example.invalid/diagnostic',
  'Auth-Failure: DMARC',
  'Delivery-Result: REJECT',
  'DKIM-Domain: example.invalid',
  'DKIM-Identity: @example.invalid',
  'DKIM-Selector: selector-1',
  'DKIM-Canonicalized-Header: SGVhZGVy',
  'DKIM-Canonicalized-Body: Qm9keQ==',
  'DKIM-ADSP-DNS: "dkim=all"',
  'DKIM-Selector-DNS: "v=DKIM1; p=key"',
  'SPF-DNS: txt: example.invalid: "v=spf1 -all"',
  'Identity-Alignment: SPF, DKIM',
  'X-Reporter-Extension: retained',
  ' folded-extension-value',
  '--full-arf',
  'Content-Type: message/rfc822',
  '',
  'From: sender@example.invalid',
  'To: recipient@example.invalid',
  'Subject: original message',
  '',
  'Original body.',
  '--full-arf--',
  '',
].join('\r\n');

function reportWithParts(parts: readonly string[], boundary = 'arf'): string {
  return [
    'MIME-Version: 1.0',
    `Content-Type: multipart/report; report-type=feedback-report; boundary="${boundary}"`,
    '',
    ...parts.flatMap((part) => [`--${boundary}`, part]),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

function feedbackPart(body: string): string {
  return ['Content-Type: message/feedback-report', '', body].join('\r\n');
}

function humanPart(text: string): string {
  return ['Content-Type: text/plain; charset=utf-8', '', text].join('\r\n');
}

function headersPart(
  text: string,
  contentType: 'text/rfc822-headers' | 'message/rfc822' = 'text/rfc822-headers',
): string {
  return [`Content-Type: ${contentType}`, '', text].join('\r\n');
}

function nestedMultipart(depth: number): string {
  let part = humanPart('nested text');
  for (let index = depth; index >= 1; index -= 1) {
    const boundary = `nested-${String(index)}`;
    part = [
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      part,
      `--${boundary}--`,
    ].join('\r\n');
  }
  return part;
}

describe('DMARC failure-report parser', () => {
  it('parses the three required ARF report parts', async () => {
    const result = await parseFailureReport(MINIMAL_REPORT);

    expect(result.ok).toBe(true);
    expect(result.schemaGeneration).toBe('rfc9991');
    expect(result.data).toMatchObject({
      humanReadable: 'A synthetic failure report.',
      feedback: {
        feedbackType: 'auth-failure',
        authFailure: 'dmarc',
        identityAlignment: ['dkim'],
      },
      original: {
        kind: 'headers-only',
        contentType: 'text/rfc822-headers',
      },
    });
    expect(result.data?.original.text).toContain('Subject: synthetic message');
  });

  it('normalizes and retains every registered RFC 9991 feedback field', async () => {
    const result = await parseFailureReport(FULL_REPORT);

    expect(result.ok).toBe(true);
    expect(result.data?.feedback).toMatchObject({
      feedbackType: 'auth-failure',
      userAgent: 'report-generator/2.4',
      version: '1',
      authFailure: 'dmarc',
      identityAlignment: ['spf', 'dkim'],
      deliveryResult: 'reject',
      originalEnvelopeId: 'envelope-001',
      originalMailFrom: 'sender@example.invalid',
      arrivalDate: 'Tue, 19 Jul 2022 00:57:48 +0000',
      reportingMta: 'dns; mx.example.invalid',
      sourceIp: '2001:db8::1',
      sourcePort: 44321,
      incidents: 3,
      authenticationResults: [
        'mx.example.invalid; dkim=fail header.d=example.invalid',
        'mx.example.invalid; spf=fail smtp.mailfrom=example.invalid',
      ],
      originalRcptTo: ['first@example.invalid', 'second@example.invalid'],
      reportedDomain: ['example.invalid'],
      reportedUri: ['https://example.invalid/diagnostic'],
      dkimDomain: 'example.invalid',
      dkimIdentity: '@example.invalid',
      dkimSelector: 'selector-1',
      dkimCanonicalizedHeader: 'SGVhZGVy',
      dkimCanonicalizedBody: 'Qm9keQ==',
      dkimAdspDns: 'dkim=all',
      dkimSelectorDns: 'v=DKIM1; p=key',
      spfDns: [
        {
          rrType: 'txt',
          domain: 'example.invalid',
          record: 'v=spf1 -all',
        },
      ],
      extensionFields: {
        'x-reporter-extension': ['retained folded-extension-value'],
      },
    });
    expect(result.data?.feedback.fields['identity-alignment']).toEqual([
      'SPF, DKIM',
    ]);
    expect(result.data?.original).toMatchObject({
      kind: 'full-message',
      contentType: 'message/rfc822',
    });
    expect(result.data?.original.text).toContain('Original body.');
  });

  it('accepts a redacted report with optional fields omitted entirely', async () => {
    const report = reportWithParts([
      humanPart('Only the human-readable summary remains.'),
      feedbackPart(
        [
          'Feedback-Type: auth-failure',
          'User-Agent: report-generator/1.0',
          'Version: 1',
          'Auth-Failure: dmarc',
          'Identity-Alignment: none',
        ].join('\r\n'),
      ),
      headersPart('From: redacted@example.invalid\r\n'),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(true);
    expect(result.data?.feedback).toMatchObject({
      identityAlignment: ['none'],
      originalEnvelopeId: null,
      originalMailFrom: null,
      sourceIp: null,
      sourcePort: null,
      incidents: null,
      authenticationResults: [],
      originalRcptTo: [],
      reportedDomain: [],
      reportedUri: [],
      dkimCanonicalizedHeader: null,
      dkimCanonicalizedBody: null,
      spfDns: [],
    });
    expect(result.data?.feedback.fields).not.toHaveProperty(
      'original-mail-from',
    );
  });

  it('accepts the pre-RFC-9991 field shape with explicit compatibility warnings', async () => {
    const report = reportWithParts([
      humanPart('Legacy failure report.'),
      feedbackPart(
        [
          'Feedback-Type: auth-failure',
          'User-Agent: report-generator/1.0',
          'Version: 1',
          'Auth-Failure: dmarc',
        ].join('\r\n'),
      ),
      headersPart('From: sender@example.invalid\r\n'),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(true);
    expect(result.data).not.toBe(null);
    expect(result.error).toBe(null);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'pre-rfc9991-field',
          path: 'message/feedback-report/identity-alignment',
        }),
        expect.objectContaining({
          code: 'pre-rfc9991-field',
          path: 'message/feedback-report/dkim-domain',
        }),
        expect.objectContaining({
          code: 'pre-rfc9991-field',
          path: 'message/feedback-report/dkim-identity',
        }),
        expect.objectContaining({
          code: 'pre-rfc9991-field',
          path: 'message/feedback-report/dkim-selector',
        }),
        expect.objectContaining({
          code: 'pre-rfc9991-field',
          path: 'message/feedback-report/spf-dns',
        }),
      ]),
    );
  });

  it('still rejects a report missing an RFC 6591 required field', async () => {
    const report = reportWithParts([
      humanPart('Truncated failure report.'),
      feedbackPart(
        [
          'Feedback-Type: auth-failure',
          'User-Agent: report-generator/1.0',
          'Version: 1',
          'Identity-Alignment: none',
        ].join('\r\n'),
      ),
      headersPart('From: sender@example.invalid\r\n'),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(false);
    expect(result.error).toBe(
      'The machine-readable feedback part is malformed.',
    );
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'missing-required-field',
          path: 'message/feedback-report/auth-failure',
        }),
      ]),
    );
  });

  it('applies RFC 9991 conditional-field warnings only to failed aligned mechanisms', async () => {
    const report = reportWithParts([
      humanPart('Modern failure report.'),
      feedbackPart(
        [
          'Feedback-Type: auth-failure',
          'User-Agent: report-generator/1.0',
          'Version: 1',
          'Auth-Failure: dmarc',
          'Identity-Alignment: dkim',
        ].join('\r\n'),
      ),
      headersPart('From: sender@example.invalid\r\n'),
    ]);

    const result = await parseFailureReport(report);
    const missingPaths = result.warnings
      .filter((item) => item.code === 'pre-rfc9991-field')
      .map((item) => item.path);

    expect(result.ok).toBe(true);
    expect(missingPaths).toEqual([
      'message/feedback-report/dkim-domain',
      'message/feedback-report/dkim-identity',
      'message/feedback-report/dkim-selector',
    ]);
    expect(missingPaths).not.toContain('message/feedback-report/spf-dns');
  });

  it('accepts the historic Received-Date alias when Arrival-Date is absent', async () => {
    const report = reportWithParts([
      humanPart('Human text.'),
      feedbackPart(
        [
          'Feedback-Type: auth-failure',
          'User-Agent: report-generator/1.0',
          'Version: 1',
          'Auth-Failure: dmarc',
          'Identity-Alignment: none',
          'Received-Date: Tue, 19 Jul 2022 00:57:48 +0000',
        ].join('\r\n'),
      ),
      headersPart('From: sender@example.invalid\r\n'),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(true);
    expect(result.data?.feedback.arrivalDate).toBe(
      'Tue, 19 Jul 2022 00:57:48 +0000',
    );
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'received-date-alias' }),
      ]),
    );
  });

  it('returns a bounded structured failure for missing multipart parts', async () => {
    const report = reportWithParts([
      humanPart('Human text.'),
      feedbackPart(
        [
          'Feedback-Type: auth-failure',
          'User-Agent: report-generator/1.0',
          'Version: 1',
          'Auth-Failure: dmarc',
          'Identity-Alignment: none',
        ].join('\r\n'),
      ),
    ]);

    await expect(parseFailureReport(report)).resolves.toMatchObject({
      ok: false,
      data: null,
      error: 'The DMARC failure report has no original-message part.',
      warnings: [expect.objectContaining({ code: 'missing-original-part' })],
    });
  });

  it('rejects a machine part that follows the original-message part', async () => {
    const report = reportWithParts([
      humanPart('Human text.'),
      headersPart('From: sender@example.invalid\r\n'),
      feedbackPart(
        [
          'Feedback-Type: auth-failure',
          'User-Agent: report-generator/1.0',
          'Version: 1',
          'Auth-Failure: dmarc',
          'Identity-Alignment: none',
        ].join('\r\n'),
      ),
    ]);

    await expect(parseFailureReport(report)).resolves.toMatchObject({
      ok: false,
      data: null,
      warnings: [expect.objectContaining({ code: 'invalid-mime-order' })],
    });
  });

  it('rejects duplicate required fields and malformed numeric values without throwing', async () => {
    const report = reportWithParts([
      humanPart('Human text.'),
      feedbackPart(
        [
          'Feedback-Type: auth-failure',
          'User-Agent: report-generator/1.0',
          'Version: 1',
          'Version: 1',
          'Auth-Failure: dmarc',
          'Identity-Alignment: none',
          'Incidents: not-a-number',
        ].join('\r\n'),
      ),
      headersPart('From: sender@example.invalid\r\n'),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(false);
    expect(result.data?.feedback.incidents).toBe(null);
    expect(result.warnings.map(({ code }) => code)).toEqual(
      expect.arrayContaining(['duplicate-field', 'invalid-integer']),
    );
  });

  it('fails safely on MIME nesting beyond the parser ceiling', async () => {
    const report = reportWithParts([
      nestedMultipart(40),
      feedbackPart(
        [
          'Feedback-Type: auth-failure',
          'User-Agent: report-generator/1.0',
          'Version: 1',
          'Auth-Failure: dmarc',
          'Identity-Alignment: none',
        ].join('\r\n'),
      ),
      headersPart('From: sender@example.invalid\r\n'),
    ]);

    await expect(parseFailureReport(report)).resolves.toMatchObject({
      ok: false,
      data: null,
      warnings: [expect.objectContaining({ code: 'malformed-mime' })],
    });
  });

  it('bounds an oversized folded feedback field', async () => {
    const oversized = 'A'.repeat(300_000);
    const report = reportWithParts([
      humanPart('Human text.'),
      feedbackPart(
        [
          'Feedback-Type: auth-failure',
          'User-Agent: report-generator/1.0',
          'Version: 1',
          'Auth-Failure: dmarc',
          'Identity-Alignment: none',
          `X-Large: ${oversized}`,
        ].join('\r\n'),
      ),
      headersPart('From: sender@example.invalid\r\n'),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(false);
    expect(result.data?.feedback.fields['x-large']?.[0]).toHaveLength(
      256 * 1024,
    );
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'feedback-line-too-long' }),
      ]),
    );
  });
});
