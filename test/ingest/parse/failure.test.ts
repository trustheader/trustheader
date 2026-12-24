import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it } from "vitest";

import { parseFailureReport } from "../../../src/ingest/parse/failure";

const MINIMAL_REPORT = [
  "MIME-Version: 1.0",
  'Content-Type: multipart/report; report-type=feedback-report; boundary="arf"',
  "",
  "--arf",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "A synthetic failure report.",
  "--arf",
  "Content-Type: message/feedback-report",
  "",
  "Feedback-Type: auth-failure",
  "User-Agent: report-generator/1.0",
  "Version: 1",
  "Auth-Failure: dmarc",
  "Identity-Alignment: dkim",
  "--arf",
  "Content-Type: text/rfc822-headers",
  "",
  "From: sender@example.invalid",
  "To: recipient@example.invalid",
  "Subject: synthetic message",
  "--arf--",
  "",
].join("\r\n");

const STANDARD_FEEDBACK_REPORT = readFileSync(
  fileURLToPath(
    new URL("../../fixtures/ingest/failure/standard-feedback-report.eml", import.meta.url),
  ),
  "utf8",
);

const FAILURE_DEVIATION_REPORT = readFileSync(
  fileURLToPath(
    new URL("../../fixtures/ingest/failure/real-world-deviations.eml", import.meta.url),
  ),
  "utf8",
);

const FULL_REPORT = [
  "MIME-Version: 1.0",
  'Content-Type: multipart/report; boundary="full-arf"; report-type=feedback-report',
  "",
  "--full-arf",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Human diagnostic text.",
  "--full-arf",
  "Content-Type: message/feedback-report",
  "",
  "Feedback-Type: AUTH-FAILURE",
  "User-Agent: report-generator/2.4",
  "Version: 1",
  "Original-Envelope-Id: envelope-001",
  "Original-Mail-From: sender@example.invalid",
  "Arrival-Date: Tue, 19 Jul 2022 00:57:48 +0000",
  "Reporting-MTA: dns; mx.example.invalid",
  "Source-IP: 2001:0DB8:0:0:0:0:0:1",
  "Source-Port: 44321",
  "Incidents: 3",
  "Authentication-Results: mx.example.invalid; dkim=fail header.d=example.invalid",
  "Authentication-Results: mx.example.invalid; spf=fail smtp.mailfrom=example.invalid",
  "Original-Rcpt-To: first@example.invalid",
  "Original-Rcpt-To: second@example.invalid",
  "Reported-Domain: example.invalid",
  "Reported-URI: https://example.invalid/diagnostic",
  "Auth-Failure: DMARC",
  "Delivery-Result: REJECT",
  "DKIM-Domain: example.invalid",
  "DKIM-Identity: @example.invalid",
  "DKIM-Selector: selector-1",
  "DKIM-Canonicalized-Header: SGVhZGVy",
  "DKIM-Canonicalized-Body: Qm9keQ==",
  'DKIM-ADSP-DNS: "dkim=all"',
  'DKIM-Selector-DNS: "v=DKIM1; p=key"',
  'SPF-DNS: txt: example.invalid: "v=spf1 -all"',
  "Identity-Alignment: SPF, DKIM",
  "X-Reporter-Extension: retained",
  " folded-extension-value",
  "--full-arf",
  "Content-Type: message/rfc822",
  "",
  "From: sender@example.invalid",
  "To: recipient@example.invalid",
  "Subject: original message",
  "",
  "Original body.",
  "--full-arf--",
  "",
].join("\r\n");

function reportWithParts(parts: readonly string[], boundary = "arf"): string {
  return [
    "MIME-Version: 1.0",
    `Content-Type: multipart/report; report-type=feedback-report; boundary="${boundary}"`,
    "",
    ...parts.flatMap((part) => [`--${boundary}`, part]),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

function feedbackPart(body: string): string {
  return ["Content-Type: message/feedback-report", "", body].join("\r\n");
}

function humanPart(text: string): string {
  return ["Content-Type: text/plain; charset=utf-8", "", text].join("\r\n");
}

function headersPart(
  text: string,
  contentType: "text/rfc822-headers" | "message/rfc822" = "text/rfc822-headers",
): string {
  return [`Content-Type: ${contentType}`, "", text].join("\r\n");
}

function nestedMultipart(depth: number): string {
  let part = humanPart("nested text");
  for (let index = depth; index >= 1; index -= 1) {
    const boundary = `nested-${String(index)}`;
    part = [
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      part,
      `--${boundary}--`,
    ].join("\r\n");
  }
  return part;
}

describe("DMARC failure-report parser", () => {
  it("parses the standard synthetic feedback/header fixture without retaining private fields", async () => {
    const result = await parseFailureReport(STANDARD_FEEDBACK_REPORT);
    const serialized = JSON.stringify(result);

    expect(result).toMatchObject({
      ok: true,
      data: {
        feedbackType: "auth-failure",
        authFailure: ["dmarc"],
        originalMailFromDomain: "sender.example.invalid",
        originalRcptToDomain: "recipient.example.invalid",
        dkimIdentityDomain: "signing.example.invalid",
      },
    });
    expect(serialized).not.toContain("discarded-");
    expect(serialized).not.toContain("human-readable body marker");
  });

  it("retains open failure values and treats empty reporter fields as absent", async () => {
    const result = await parseFailureReport(FAILURE_DEVIATION_REPORT);

    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      feedbackType: "auth-failure",
      authFailure: ["dmarc", "future-mechanism"],
      identityAlignment: "none",
      deliveryResult: null,
      originalMailFromDomain: null,
      originalRcptToDomain: null,
      reportedDomain: null,
      sourceIp: null,
    });
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "field-comments-normalized",
          path: "message/feedback-report/feedback-type",
        }),
        expect.objectContaining({
          code: "unknown-auth-failure",
          path: "message/feedback-report/auth-failure",
        }),
      ]),
    );
  });

  it("discards message content, unnamed headers, and every local-part at parse time", async () => {
    const report = reportWithParts([
      humanPart("private diagnostic content must disappear"),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: dkim",
          "Original-Mail-From: private-sender@example.invalid",
          "Original-Rcpt-To: private-recipient@example.net",
          "Reported-Domain: example.invalid",
          "DKIM-Identity: private-identity@signing.example.invalid",
          "X-Unnamed-Header: private extension content",
        ].join("\r\n"),
      ),
      headersPart(
        [
          "From: private-sender@example.invalid",
          "To: private-recipient@example.net",
          "Subject: private subject content",
          "X-Private: private header content",
          "",
          "private message body content",
        ].join("\r\n"),
        "message/rfc822",
      ),
    ]);

    const result = await parseFailureReport(report);
    const serialized = JSON.stringify(result);

    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      originalMailFromDomain: "example.invalid",
      originalRcptToDomain: "example.net",
      dkimIdentityDomain: "signing.example.invalid",
    });
    expect(serialized).not.toContain("private-sender");
    expect(serialized).not.toContain("private-recipient");
    expect(serialized).not.toContain("private-identity");
    expect(serialized).not.toContain("private subject content");
    expect(serialized).not.toContain("private header content");
    expect(serialized).not.toContain("private message body content");
    expect(serialized).not.toContain("private diagnostic content");
    expect(serialized).not.toContain("private extension content");
  });

  it("rejects address-bearing tokens without an at-sign instead of treating them as domains", async () => {
    const report = reportWithParts([
      humanPart("Failure report."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: dkim",
          "Reported-Domain: example.invalid",
          "Original-Mail-From: not-a-mailbox.invalid",
          "Original-Rcpt-To: also-not-a-mailbox.invalid",
          "DKIM-Identity: not-a-dkim-identity.invalid",
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      originalMailFromDomain: null,
      originalRcptToDomain: null,
      dkimIdentityDomain: null,
    });
    expect(
      result.warnings.filter(({ code }) => code === "invalid-domain-field").map(({ path }) => path),
    ).toEqual([
      "message/feedback-report/original-mail-from",
      "message/feedback-report/original-rcpt-to",
      "message/feedback-report/dkim-identity",
    ]);
  });

  it("does not return partially parsed sensitive data when validation fails", async () => {
    const report = reportWithParts([
      humanPart("private diagnostic content"),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Original-Mail-From: private-sender@example.invalid",
          "Original-Rcpt-To: private-recipient@example.invalid",
        ].join("\r\n"),
      ),
      headersPart("Subject: private subject content\r\n"),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(false);
    expect(result.data).toBeNull();
    expect(JSON.stringify(result.warnings)).not.toContain("private-");
  });

  it("parses the three required ARF report parts", async () => {
    const result = await parseFailureReport(MINIMAL_REPORT);

    expect(result.ok).toBe(true);
    expect(result.schemaGeneration).toBe("rfc9991");
    expect(result.data).toMatchObject({
      feedbackType: "auth-failure",
      authFailure: ["dmarc"],
      identityAlignment: "dkim",
      schemaGeneration: "rfc9991",
    });
    expect(JSON.stringify(result.data)).not.toContain("synthetic message");
  });

  it("normalizes and retains only the permitted RFC 9991 analysis fields", async () => {
    const result = await parseFailureReport(FULL_REPORT);

    expect(result.ok).toBe(true);
    expect(result.data).toEqual({
      feedbackType: "auth-failure",
      authFailure: ["dmarc"],
      identityAlignment: "spf,dkim",
      deliveryResult: "reject",
      originalEnvelopeId: "envelope-001",
      originalMailFromDomain: "example.invalid",
      originalRcptToDomain: "example.invalid",
      arrivalDate: "Tue, 19 Jul 2022 00:57:48 +0000",
      sourceIp: "2001:db8::1",
      reportedDomain: "example.invalid",
      dkimDomain: "example.invalid",
      dkimIdentityDomain: "example.invalid",
      dkimSelector: "selector-1",
      spfDns: 'txt: example.invalid: "v=spf1 -all"',
      schemaGeneration: "rfc9991",
    });
    expect(JSON.stringify(result.data)).not.toContain("Original body.");
    expect(JSON.stringify(result.data)).not.toContain("retained folded");
  });

  it("accepts a redacted report with optional fields omitted entirely", async () => {
    const report = reportWithParts([
      humanPart("Only the human-readable summary remains."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
        ].join("\r\n"),
      ),
      headersPart("From: redacted@example.invalid\r\n"),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      identityAlignment: "none",
      originalEnvelopeId: null,
      originalMailFromDomain: null,
      sourceIp: null,
      originalRcptToDomain: null,
      reportedDomain: null,
      spfDns: null,
    });
  });

  it("accepts the pre-RFC-9991 field shape with explicit compatibility warnings", async () => {
    const report = reportWithParts([
      humanPart("Legacy failure report."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(true);
    expect(result.data).not.toBe(null);
    expect(result.error).toBe(null);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "pre-rfc9991-field",
          path: "message/feedback-report/identity-alignment",
        }),
        expect.objectContaining({
          code: "pre-rfc9991-field",
          path: "message/feedback-report/dkim-domain",
        }),
        expect.objectContaining({
          code: "pre-rfc9991-field",
          path: "message/feedback-report/dkim-identity",
        }),
        expect.objectContaining({
          code: "pre-rfc9991-field",
          path: "message/feedback-report/dkim-selector",
        }),
        expect.objectContaining({
          code: "pre-rfc9991-field",
          path: "message/feedback-report/spf-dns",
        }),
      ]),
    );
  });

  it("still rejects a report missing an RFC 6591 required field", async () => {
    const report = reportWithParts([
      humanPart("Truncated failure report."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Identity-Alignment: none",
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(false);
    expect(result.error).toBe("The machine-readable feedback part is malformed.");
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-required-field",
          path: "message/feedback-report/auth-failure",
        }),
      ]),
    );
  });

  it("retains repeatable authentication-failure mechanisms as safe tokens", async () => {
    const report = reportWithParts([
      humanPart("Failure report."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Auth-Failure: spf",
          "Identity-Alignment: none",
          "Reported-Domain: example.invalid",
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(true);
    expect(result.data?.authFailure).toEqual(["dmarc", "spf"]);
    expect(result.warnings.map(({ code }) => code)).not.toContain("duplicate-field");
  });

  it("applies RFC 9991 conditional-field warnings only to failed aligned mechanisms", async () => {
    const report = reportWithParts([
      humanPart("Modern failure report."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: dkim",
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    const result = await parseFailureReport(report);
    const missingPaths = result.warnings
      .filter((item) => item.code === "pre-rfc9991-field")
      .map((item) => item.path);

    expect(result.ok).toBe(true);
    expect(missingPaths).toEqual([
      "message/feedback-report/dkim-domain",
      "message/feedback-report/dkim-identity",
      "message/feedback-report/dkim-selector",
    ]);
    expect(missingPaths).not.toContain("message/feedback-report/spf-dns");
  });

  it("accepts the historic Received-Date alias when Arrival-Date is absent", async () => {
    const report = reportWithParts([
      humanPart("Human text."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
          "Received-Date: Tue, 19 Jul 2022 00:57:48 +0000",
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(true);
    expect(result.data?.arrivalDate).toBe("Tue, 19 Jul 2022 00:57:48 +0000");
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "received-date-alias" })]),
    );
  });

  it("returns a bounded structured failure for missing multipart parts", async () => {
    const report = reportWithParts([
      humanPart("Human text."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
        ].join("\r\n"),
      ),
    ]);

    await expect(parseFailureReport(report)).resolves.toMatchObject({
      ok: false,
      data: null,
      error: "The DMARC failure report has no original-message part.",
      warnings: [expect.objectContaining({ code: "missing-original-part" })],
    });
  });

  it("rejects a machine part that follows the original-message part", async () => {
    const report = reportWithParts([
      humanPart("Human text."),
      headersPart("From: sender@example.invalid\r\n"),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
        ].join("\r\n"),
      ),
    ]);

    await expect(parseFailureReport(report)).resolves.toMatchObject({
      ok: false,
      data: null,
      warnings: [expect.objectContaining({ code: "invalid-mime-order" })],
    });
  });

  it("rejects duplicate required fields and malformed numeric values without throwing", async () => {
    const report = reportWithParts([
      humanPart("Human text."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
          "Incidents: not-a-number",
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(false);
    expect(result.data).toBeNull();
    expect(result.warnings.map(({ code }) => code)).toEqual(
      expect.arrayContaining(["duplicate-field", "invalid-integer"]),
    );
  });

  it("fails safely on MIME nesting beyond the parser ceiling", async () => {
    const report = reportWithParts([
      nestedMultipart(40),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    await expect(parseFailureReport(report)).resolves.toMatchObject({
      ok: false,
      data: null,
      warnings: [expect.objectContaining({ code: "malformed-mime" })],
    });
  });

  it("bounds an oversized folded feedback field", async () => {
    const oversized = "A".repeat(300_000);
    const report = reportWithParts([
      humanPart("Human text."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
          `X-Large: ${oversized}`,
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(false);
    expect(result.data).toBeNull();
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "feedback-line-too-long" })]),
    );
  });

  it("fails closed when hostile input exceeds the shared warning budget", async () => {
    const report = reportWithParts([
      humanPart("Failure report."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
          ...Array.from({ length: 20_000 }, () => "bad"),
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    await expect(parseFailureReport(report)).rejects.toMatchObject({
      kind: "malformed-input",
      code: "cardinality-budget-exceeded",
      dimension: "parseWarnings",
      maximum: 256,
      attempted: 257,
    });
  });

  it("caps the number of feedback fields parsed from hostile input", async () => {
    const report = reportWithParts([
      humanPart("Failure report."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
          ...Array.from({ length: 2_000 }, (_, index) => `X-Field-${String(index)}: value`),
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    const result = await parseFailureReport(report);

    expect(result.ok).toBe(false);
    expect(result.data).toBeNull();
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "feedback-field-count-exceeded" })]),
    );
  });

  it("accepts HTML-only Part 1, empty Part 1, and multipart/signed ARF wrappers", async () => {
    const htmlOnlyReport = reportWithParts([
      [
        "Content-Type: text/html; charset=utf-8",
        "",
        "<!DOCTYPE html><html><body>DMARC failure</body></html>",
      ].join("\r\n"),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
          "Reported-Domain: example.invalid",
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);
    const htmlResult = await parseFailureReport(htmlOnlyReport);
    expect(htmlResult.ok).toBe(true);
    expect(htmlResult.data?.reportedDomain).toBe("example.invalid");

    const emptyHumanReport = reportWithParts([
      humanPart(""),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
          "Reported-Domain: example.invalid",
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);
    const emptyHumanResult = await parseFailureReport(emptyHumanReport);
    expect(emptyHumanResult.ok).toBe(true);

    const signedReport = [
      "MIME-Version: 1.0",
      'Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="sig-outer"',
      "",
      "--sig-outer",
      'Content-Type: multipart/report; report-type=feedback-report; boundary="inner-arf"',
      "",
      "--inner-arf",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Signed failure report.",
      "--inner-arf",
      "Content-Type: message/feedback-report",
      "",
      "Feedback-Type: auth-failure",
      "User-Agent: report-generator/1.0",
      "Version: 1",
      "Auth-Failure: dmarc",
      "Identity-Alignment: none",
      "Reported-Domain: example.invalid",
      "--inner-arf",
      "Content-Type: text/rfc822-headers",
      "",
      "From: sender@example.invalid",
      "--inner-arf--",
      "--sig-outer",
      'Content-Type: application/pkcs7-signature; name="smime.p7s"',
      "Content-Transfer-Encoding: base64",
      "",
      "c2lnbmF0dXJl",
      "--sig-outer--",
      "",
    ].join("\r\n");
    const signedResult = await parseFailureReport(signedReport);
    expect(signedResult.ok).toBe(true);
    expect(signedResult.data?.reportedDomain).toBe("example.invalid");
  });

  it("strictly validates and caps sourceIp, arrivalDate, dkimSelector, and spfDns", async () => {
    const report = reportWithParts([
      humanPart("Failure report."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
          "Reported-Domain: example.invalid",
          `Source-IP: not-an-ip-${"x".repeat(200)}`,
          `Arrival-Date: not-a-date-${"y".repeat(200)}`,
          `DKIM-Selector: bad selector! ${"z".repeat(300)}`,
          `SPF-DNS: txt: example.invalid: "v=spf1 ${"a".repeat(3000)} -all"`,
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    const result = await parseFailureReport(report);
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      sourceIp: null,
      arrivalDate: null,
      dkimSelector: null,
      spfDns: null,
    });
    expect(result.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining([
        "invalid-source-ip",
        "invalid-arrival-date",
        "invalid-dkim-selector",
        "invalid-spf-dns",
      ]),
    );
  });

  it("trims long interior horizontal-whitespace runs in linear time", async () => {
    const report = reportWithParts([
      humanPart("Failure report."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
          `X-Note: a${" ".repeat(30_000)}b`,
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    const started = performance.now();
    const result = await parseFailureReport(report);
    const elapsedMs = performance.now() - started;

    expect(result.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(250);
  });

  it("stops processing an oversized feedback line immediately and resets the active field", async () => {
    const report = reportWithParts([
      humanPart("Failure report."),
      feedbackPart(
        [
          "Feedback-Type: auth-failure",
          "User-Agent: report-generator/1.0",
          "Version: 1",
          "Auth-Failure: dmarc",
          "Identity-Alignment: none",
          `X-Large: ${"a".repeat(260_000)} ${"b".repeat(10_000)}`,
          " folded-after-oversized-line",
        ].join("\r\n"),
      ),
      headersPart("From: sender@example.invalid\r\n"),
    ]);

    const result = await parseFailureReport(report);
    const warningCodes = result.warnings.map((entry) => entry.code);

    expect(result.ok).toBe(false);
    expect(result.data).toBeNull();
    expect(warningCodes).toContain("feedback-line-too-long");
    expect(warningCodes).toContain("orphan-folded-line");
    expect(warningCodes).not.toContain("feedback-field-too-long");
  });

  it("accepts a multipart/signed failure report whose embedded Content-Type folds before the media type", async () => {
    const foldedSignedReport = [
      "MIME-Version: 1.0",
      'Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="sig-outer"',
      "",
      "--sig-outer",
      "Content-Type:",
      ' multipart/report; report-type=feedback-report; boundary="inner-arf"',
      "",
      "--inner-arf",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Signed failure report.",
      "--inner-arf",
      "Content-Type: message/feedback-report",
      "",
      "Feedback-Type: auth-failure",
      "User-Agent: report-generator/1.0",
      "Version: 1",
      "Auth-Failure: dmarc",
      "Identity-Alignment: none",
      "Reported-Domain: example.invalid",
      "--inner-arf",
      "Content-Type: text/rfc822-headers",
      "",
      "From: sender@example.invalid",
      "--inner-arf--",
      "--sig-outer",
      'Content-Type: application/pkcs7-signature; name="smime.p7s"',
      "Content-Transfer-Encoding: base64",
      "",
      "c2lnbmF0dXJl",
      "--sig-outer--",
      "",
    ].join("\r\n");

    const result = await parseFailureReport(foldedSignedReport);

    expect(result.ok).toBe(true);
    expect(result.data?.reportedDomain).toBe("example.invalid");
  });

  it("checks embedded multipart/report headers in multipart/signed messages in linear time", async () => {
    const repeatedFolded = "Content-Type:\r\n multipart/report\r\n ".repeat(2_000);
    const nonFeedbackSigned = [
      "MIME-Version: 1.0",
      'Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="sig-outer"',
      "",
      "--sig-outer",
      repeatedFolded,
      "--sig-outer--",
      "",
    ].join("\r\n");

    const started = performance.now();
    const result = await parseFailureReport(nonFeedbackSigned);
    const elapsedMs = performance.now() - started;

    expect(result.ok).toBe(false);
    expect(result.warnings.map((entry) => entry.code)).toContain("invalid-mime-type");
    expect(elapsedMs).toBeLessThan(250);
  });
});
