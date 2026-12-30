import { gzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

import {
  decodeMessage,
  decompressGzip,
  decompressGzipStream,
  detectFormat,
  disambiguateReport,
  extractZip,
  parseMimeMessage,
  parseXmlRoot,
  unwrapPayload,
} from "../../../src/ingest/decode";
import { parseTlsRptReport } from "../../../src/ingest/parse/tlsrpt";

const encoder = new TextEncoder();

describe("ingest decode boundary", () => {
  it("detects magic bytes and retains, but does not trust, metadata", async () => {
    expect(detectFormat(new Uint8Array([0x1f, 0x8b, 0x00]))).toBe("gzip");
    expect(detectFormat(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]))).toBe("zip");
    expect(detectFormat(encoder.encode('<?xml version="1.0"?>'))).toBe("xml");
    expect(detectFormat(encoder.encode('{"ok":true}'))).toBe("json");
    expect(detectFormat(encoder.encode("not a report"))).toBe("unknown");

    await expect(
      unwrapPayload(encoder.encode('<?xml version="1.0"?>'), {
        filename: "misleading.json",
        declaredContentType: "application/json",
      }),
    ).resolves.toMatchObject([
      {
        format: "xml",
        diagnostics: {
          filename: "misleading.json",
          declaredContentType: "application/json",
        },
      },
    ]);
  });

  it("decompresses GZIP incrementally and tolerates trailing CRLF bytes", async () => {
    const payload = encoder.encode("<report/>");
    const compressed = gzipSync(payload);
    const withTrailingBytes = new Uint8Array(compressed.byteLength + 2);
    withTrailingBytes.set(compressed);
    withTrailingBytes.set([0x0d, 0x0a], compressed.byteLength);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(withTrailingBytes.slice(0, 3));
        controller.enqueue(withTrailingBytes.slice(3));
        controller.close();
      },
    });

    await expect(decompressGzipStream(stream, { maxDecompressedBytes: 1024 })).resolves.toEqual(
      payload,
    );
  });

  it("keeps the valid GZIP member when a reporter appends non-zero trailer bytes", async () => {
    const payload = encoder.encode("<report/>");
    const compressed = gzipSync(payload);
    const trailer = encoder.encode("reporter trailer");
    const withTrailer = new Uint8Array(compressed.byteLength + trailer.byteLength);
    withTrailer.set(compressed);
    withTrailer.set(trailer, compressed.byteLength);

    await expect(decompressGzip(withTrailer, { maxDecompressedBytes: 1024 })).resolves.toEqual(
      payload,
    );
  });

  it("rejects truncated GZIP and output above the streaming ceiling", async () => {
    const compressed = gzipSync(encoder.encode("<report/>"));
    await expect(
      decompressGzip(compressed.slice(0, compressed.byteLength - 4), {
        maxDecompressedBytes: 1024,
      }),
    ).rejects.toMatchObject({
      kind: "malformed-input",
      code: "invalid-gzip",
    });

    const bomb = gzipSync(new Uint8Array(128 * 1024).fill(0x41));
    await expect(decompressGzip(bomb, { maxDecompressedBytes: 64 * 1024 })).rejects.toMatchObject({
      kind: "malformed-input",
      code: "decompressed-size-exceeded",
    });
  });

  it("checks ZIP central-directory sizes before inflating and handles every entry", async () => {
    const archive = zipSync({
      "first.xml": encoder.encode("<first/>"),
      "second.json": encoder.encode('{"second":true}'),
    });
    const entries = await extractZip(archive, { maxDecompressedBytes: 1024 });
    expect(entries.map((entry) => entry.name)).toEqual(["first.xml", "second.json"]);
    expect(new TextDecoder().decode(entries[0]?.bytes)).toBe("<first/>");
    expect(new TextDecoder().decode(entries[1]?.bytes)).toBe('{"second":true}');

    const bomb = zipSync({
      "payload.bin": new Uint8Array(96 * 1024).fill(0x41),
    });
    await expect(extractZip(bomb, { maxDecompressedBytes: 64 * 1024 })).rejects.toMatchObject({
      kind: "malformed-input",
      code: "zip-entry-size-exceeded",
    });

    const nestedArchive = zipSync({
      "inner.zip": zipSync({ "nested.xml": encoder.encode("<feedback/>") }),
    });
    await expect(
      unwrapPayload(nestedArchive, {
        maxDecompressedBytes: 1024,
        maxContainerDepth: 2,
      }),
    ).resolves.toMatchObject([expect.objectContaining({ format: "xml", containerDepth: 2 })]);
  });

  it("rejects a ZIP whose central entry has no local file", async () => {
    const complete = new Uint8Array(
      zipSync({
        "first.xml": encoder.encode("<first/>"),
        "second.xml": encoder.encode("<second/>"),
      }),
    );
    const completeView = new DataView(complete.buffer, complete.byteOffset, complete.byteLength);
    const centralOffset = completeView.getUint32(complete.length - 6, true);
    const firstLength =
      30 +
      completeView.getUint16(26, true) +
      completeView.getUint16(28, true) +
      completeView.getUint32(18, true);
    const secondLength =
      30 +
      completeView.getUint16(firstLength + 26, true) +
      completeView.getUint16(firstLength + 28, true) +
      completeView.getUint32(firstLength + 18, true);
    const archive = new Uint8Array(complete.length - secondLength);
    archive.set(complete.slice(0, firstLength));
    archive.set(complete.slice(centralOffset), firstLength);
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
    view.setUint32(archive.length - 6, firstLength, true);

    await expect(
      Promise.race([
        extractZip(archive, { maxDecompressedBytes: 1024 }),
        new Promise<never>((_, reject) => {
          setTimeout(() => {
            reject(new Error("ZIP extraction timed out"));
          }, 100);
        }),
      ]),
    ).rejects.toMatchObject({
      kind: "malformed-input",
      code: "invalid-zip",
    });
  });

  it("rejects DTD/entity bytes before the XML parser and enforces nesting depth", async () => {
    const parserInput = encoder.encode(
      '<!DOCTYPE report [<!ENTITY x "unsafe">]><report>&x;</report>',
    );
    expect(() => parseXmlRoot(parserInput)).toThrow(
      expect.objectContaining({
        kind: "malformed-input",
        code: "doctype-or-entity",
      }),
    );

    const nested = gzipSync(gzipSync(encoder.encode("<report/>")));
    await expect(
      unwrapPayload(nested, {
        maxDecompressedBytes: 1024,
        maxContainerDepth: 1,
      }),
    ).rejects.toMatchObject({
      kind: "malformed-input",
      code: "container-depth-exceeded",
    });

    const leaves = await unwrapPayload(encoder.encode("unrecognised"), {
      maxDecompressedBytes: 1024,
      maxContainerDepth: 1,
    });
    expect(leaves).toHaveLength(1);
    expect(leaves[0]?.format).toBe("unknown");

    await expect(
      unwrapPayload(new Uint8Array(1025), {
        maxDecompressedBytes: 1024,
      }),
    ).rejects.toMatchObject({
      kind: "malformed-input",
      code: "decompressed-size-exceeded",
    });
  });

  it("shares the output ceiling across every attachment in one message", async () => {
    const compressed = gzipSync(new Uint8Array(700).fill(0x41));
    const encoded = base64Encode(compressed);
    const message = [
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: application/gzip",
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="one.gz"',
      "",
      encoded,
      "--b",
      "Content-Type: application/gzip",
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="two.gz"',
      "",
      encoded,
      "--b--",
      "",
    ].join("\r\n");

    const decoded = await decodeMessage(message, {
      maxDecompressedBytes: 1024,
    });

    expect(decoded.reports).toHaveLength(2);
    expect(decoded.reports[0]?.error).toBeNull();
    expect(decoded.reports[1]?.error).toMatchObject({
      kind: "malformed-input",
      code: "decompressed-size-exceeded",
    });
  });

  it("parses MIME headers and every attachment without making no-attachment mail fatal", async () => {
    const message = [
      "From: sender@example.invalid",
      "To: recipient@example.invalid",
      "Subject: synthetic report",
      "Message-ID: <message@example.invalid>",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain",
      "",
      "body",
      "--b",
      "Content-Type: application/xml",
      'Content-Disposition: attachment; filename="report.xml"',
      "",
      "<feedback/>",
      "--b",
      "Content-Type: application/json",
      'Content-Disposition: inline; filename="report.json"',
      "",
      '{"ok":true}',
      "--b--",
      "",
    ].join("\r\n");
    const parsed = await parseMimeMessage(message);
    expect(parsed.ok).toBe(true);
    expect(parsed.subject).toBe("synthetic report");
    expect(parsed.messageId).toBe("<message@example.invalid>");
    expect(parsed.attachments).toHaveLength(2);
    expect(parsed.attachments.map((attachment) => attachment.filename)).toEqual([
      "report.xml",
      "report.json",
    ]);

    const decoded = await decodeMessage(
      message.replace("<feedback/>", "<feedback><report_metadata/><policy_published/></feedback>"),
    );
    expect(decoded.reports.map((report) => report.reportType)).toEqual([
      "dmarc-aggregate",
      "unknown",
    ]);

    const hardened = await decodeMessage(
      message.replace("<feedback/>", "<!DOCTYPE feedback><feedback/>"),
    );
    expect(hardened.reports[0]?.error).toMatchObject({
      kind: "malformed-input",
      code: "doctype-or-entity",
    });

    const noAttachment = await parseMimeMessage(
      "From: sender@example.invalid\r\nContent-Type: text/plain\r\n\r\nhello",
    );
    expect(noAttachment.ok).toBe(true);
    expect(noAttachment.attachments).toEqual([]);
    await expect(
      decodeMessage("From: sender@example.invalid\r\nContent-Type: text/plain\r\n\r\nhello"),
    ).resolves.toMatchObject({
      reports: [{ reportType: "unknown", attachment: null, error: null }],
    });

    await expect(parseMimeMessage("not a complete MIME envelope")).resolves.toEqual(
      expect.objectContaining({ ok: true, attachments: [] }),
    );
  });

  it("disambiguates aggregate XML, TLS JSON, ARF, and unknown content by validated roots", async () => {
    const aggregate = encoder.encode(
      "<feedback><report_metadata/><policy_published/><record/></feedback>",
    );
    const tls = encoder.encode(
      JSON.stringify({
        "organization-name": "Example",
        "date-range": {
          "start-datetime": "2026-08-17T00:00:00Z",
          "end-datetime": "2026-08-17T23:59:59Z",
        },
        "contact-info": "postmaster@example.invalid",
        "report-id": "synthetic-tls-001",
        policies: [
          {
            policy: {
              "policy-type": "sts",
              "policy-string": ["version: STSv1", "mode: testing"],
              "policy-domain": "example.invalid",
            },
            summary: {
              "total-successful-session-count": 1,
              "total-failure-session-count": 0,
            },
          },
        ],
      }),
    );
    const arf = encoder.encode(
      "Feedback-Type: abuse\r\nReporting-MTA: dns; example.invalid\r\nOriginal-Mail-From: sender@example.invalid\r\n",
    );

    expect(
      disambiguateReport({
        bytes: aggregate,
        subject: "TLS report",
        filename: "misleading.json",
      }).reportType,
    ).toBe("dmarc-aggregate");
    expect(disambiguateReport({ bytes: tls }).reportType).toBe("tlsrpt");
    expect(
      disambiguateReport({
        bytes: encoder.encode(
          JSON.stringify({
            "organization-name": "Example",
            "date-range": {
              "start-datetime": "2026-08-17T00:00:00Z",
              "end-datetime": "2026-08-17T23:59:59Z",
            },
            "contact-info": "postmaster@example.invalid",
            "report-id": "synthetic-tls-no-policy-001",
            policies: [
              {
                policy: {
                  "policy-type": "no-policy-found",
                  "policy-domain": "example.invalid",
                },
                summary: {
                  "total-successful-session-count": 0,
                  "total-failure-session-count": 1,
                },
              },
            ],
          }),
        ),
      }).reportType,
    ).toBe("tlsrpt");
    expect(
      disambiguateReport({
        bytes: encoder.encode(
          new TextDecoder().decode(tls).replace("2026-08-17T00:00:00Z", "2026-02-30T00:00:00Z"),
        ),
      }).reportType,
    ).toBe("tlsrpt");
    const invertedTls = encoder.encode(
      new TextDecoder().decode(tls).replace("2026-08-17T00:00:00Z", "2026-08-18T00:00:00Z"),
    );
    expect(disambiguateReport({ bytes: invertedTls }).reportType).toBe("tlsrpt");
    expect(parseTlsRptReport(invertedTls).warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "invalid-period" })]),
    );
    expect(
      disambiguateReport({
        bytes: encoder.encode(
          new TextDecoder().decode(tls).replace("Example", "<!DOCTYPE Example"),
        ),
      }).reportType,
    ).toBe("tlsrpt");
    expect(
      disambiguateReport({
        bytes: encoder.encode(
          JSON.stringify({
            "organization-name": "Example",
            "date-range": {
              "start-datetime": "2026-08-17T00:00:00Z",
              "end-datetime": "2026-08-17T23:59:59Z",
            },
            "contact-info": "postmaster@example.invalid",
            policies: [],
          }),
        ),
      }).reportType,
    ).toBe("unknown");
    expect(
      disambiguateReport({
        bytes: encoder.encode(
          '<x:feedback xmlns:x="urn:example:unrelated"><x:report_metadata/><x:policy_published/></x:feedback>',
        ),
      }).reportType,
    ).toBe("unknown");
    expect(disambiguateReport({ bytes: arf }).reportType).toBe("dmarc-failure");
    expect(disambiguateReport({ bytes: encoder.encode("not a report") }).reportType).toBe(
      "unknown",
    );

    const arfMime = [
      'Content-Type: multipart/report; report-type=feedback-report; boundary="a"',
      "",
      "--a",
      "Content-Type: message/feedback-report",
      "",
      "Feedback-Type: abuse",
      "Reporting-MTA: dns; example.invalid",
      "Original-Mail-From: sender@example.invalid",
      "--a--",
      "",
    ].join("\r\n");
    const parsedArf = await parseMimeMessage(arfMime);
    expect(disambiguateReport({ bytes: arf, mime: parsedArf }).reportType).toBe("dmarc-failure");
    expect(
      disambiguateReport({
        bytes: encoder.encode("<unrelated/>"),
        mime: parsedArf,
      }).reportType,
    ).toBe("unknown");
  });

  it("combines the standard feedback and original-header parts into one failure report", async () => {
    const message = [
      'Content-Type: multipart/report; report-type=feedback-report; boundary="a"',
      "",
      "--a",
      "Content-Type: text/plain",
      "",
      "Failure report",
      "--a",
      "Content-Type: message/feedback-report",
      "",
      "Feedback-Type: auth-failure",
      "Original-Mail-From: sender@example.invalid",
      "--a",
      "Content-Type: text/rfc822-headers",
      "",
      "From: sender@example.invalid",
      "To: recipient@example.invalid",
      "",
      "--a--",
      "",
    ].join("\r\n");

    const decoded = await decodeMessage(message);

    expect(decoded.reports.map((report) => report.reportType)).toEqual(["dmarc-failure"]);
  });

  it("accounts the combined original-header part against the hostile-input byte ceiling", async () => {
    const message = [
      'Content-Type: multipart/report; report-type=feedback-report; boundary="a"',
      "",
      "--a",
      "Content-Type: text/plain",
      "",
      "Failure report",
      "--a",
      "Content-Type: message/feedback-report",
      "",
      "Feedback-Type: auth-failure",
      "Original-Mail-From: sender@example.invalid",
      "--a",
      "Content-Type: text/rfc822-headers",
      "",
      `X-Synthetic-Padding: ${"x".repeat(512)}`,
      "--a--",
      "",
    ].join("\r\n");

    const decoded = await decodeMessage(message, { maxDecompressedBytes: 256 });

    expect(decoded.reports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          error: expect.objectContaining({ code: "decompressed-size-exceeded" }),
        }),
      ]),
    );
  });

  it("aborts forged-size ZIP bombs synchronously, ignores directory entries, and validates EOCD comment length", async () => {
    // 1. Forged-size ZIP bomb: central directory and local header claim 16 bytes,
    //    actual DEFLATE stream expands to 512 KiB.
    const realBomb = new Uint8Array(
      zipSync({
        "bomb.xml": new Uint8Array(512 * 1024).fill(0x41),
      }),
    );
    const bombView = new DataView(realBomb.buffer, realBomb.byteOffset, realBomb.byteLength);
    const centralOffset = bombView.getUint32(realBomb.byteLength - 6, true);
    bombView.setUint32(22, 16, true); // forged local uncompressedSize
    bombView.setUint32(centralOffset + 24, 16, true); // forged central uncompressedSize

    await expect(extractZip(realBomb, { maxDecompressedBytes: 64 * 1024 })).rejects.toMatchObject({
      kind: "malformed-input",
      code: "zip-entry-size-exceeded",
    });

    // 2. Directory entries (trailing "/" and 0 bytes) are ignored by extractZip.
    const withDirectory = zipSync({
      "reports/": new Uint8Array(0),
      "reports/sample.xml": encoder.encode("<feedback/>"),
    });
    const entries = await extractZip(withDirectory, { maxDecompressedBytes: 1024 });
    expect(entries.map((entry) => entry.name)).toEqual(["reports/sample.xml"]);

    // 3. Fake EOCD signature inside the ZIP archive comment must not fool findEndRecord.
    const baseZip = zipSync({ "report.xml": encoder.encode("<feedback/>") });
    const fakeComment = new Uint8Array([
      0x50, 0x4b, 0x05, 0x06, 0x00, 0x00, 0x00, 0x00, 0xaa, 0xbb,
    ]);
    const zipWithFakeEocdComment = new Uint8Array(baseZip.byteLength + fakeComment.byteLength);
    zipWithFakeEocdComment.set(baseZip);
    zipWithFakeEocdComment.set(fakeComment, baseZip.byteLength);
    const commentView = new DataView(
      zipWithFakeEocdComment.buffer,
      zipWithFakeEocdComment.byteOffset,
      zipWithFakeEocdComment.byteLength,
    );
    commentView.setUint16(baseZip.byteLength - 2, fakeComment.byteLength, true);

    const commentedEntries = await extractZip(zipWithFakeEocdComment, {
      maxDecompressedBytes: 1024,
    });
    expect(commentedEntries.map((entry) => entry.name)).toEqual(["report.xml"]);
  });

  it("rejects reserved GZIP FLG bits before fflate and cancels stream readers on oversize abort", async () => {
    const validGzip = gzipSync(encoder.encode("<report/>"));
    const reservedFlagGzip = new Uint8Array(validGzip);
    reservedFlagGzip[3] = (reservedFlagGzip[3] ?? 0) | 0x20;
    await expect(
      decompressGzip(reservedFlagGzip, { maxDecompressedBytes: 1024 }),
    ).rejects.toMatchObject({
      kind: "malformed-input",
      code: "invalid-gzip",
    });

    const bombWithReservedFlag = new Uint8Array(gzipSync(new Uint8Array(256 * 1024).fill(0x41)));
    bombWithReservedFlag[3] = (bombWithReservedFlag[3] ?? 0) | 0xe0;
    await expect(
      decompressGzip(bombWithReservedFlag, { maxDecompressedBytes: 1024 }),
    ).rejects.toMatchObject({
      kind: "malformed-input",
      code: "invalid-gzip",
    });

    // Oversize bomb with trailing bytes hits the fflate path and must rethrow decompressed-size-exceeded.
    const bombWithTrailer = new Uint8Array(gzipSync(new Uint8Array(256 * 1024).fill(0x41)));
    const trailer = encoder.encode("opaque-trailer");
    const combinedBomb = new Uint8Array(bombWithTrailer.byteLength + trailer.byteLength);
    combinedBomb.set(bombWithTrailer);
    combinedBomb.set(trailer, bombWithTrailer.byteLength);
    await expect(
      decompressGzip(combinedBomb, { maxDecompressedBytes: 4096 }),
    ).rejects.toMatchObject({
      kind: "malformed-input",
      code: "decompressed-size-exceeded",
    });

    // Reader cancellation on compressed-size-exceeded abort.
    let cancelled = false;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(2048).fill(0x1f));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      decompressGzipStream(oversizedStream, { maxCompressedBytes: 1024 }),
    ).rejects.toMatchObject({
      kind: "malformed-input",
      code: "compressed-size-exceeded",
    });
    expect(cancelled).toBe(true);
  });

  it("passes remaining decompressed byte budget into nested ZIP and GZIP extractors", async () => {
    const budget = { decompressedBytes: 900 };
    const zipArchive = zipSync({
      "entry.xml": new Uint8Array(500).fill(0x41),
    });
    await expect(
      unwrapPayload(zipArchive, {
        maxDecompressedBytes: 1024,
        budget,
      }),
    ).rejects.toMatchObject({
      kind: "malformed-input",
      code: "zip-entry-size-exceeded",
    });
    expect(budget.decompressedBytes).toBe(900);
  });

  it("allows HTML DOCTYPE in ARF original parts and JSON TLS-RPT while rejecting XML DOCTYPE/ENTITY", async () => {
    const arfWithHtmlOriginal = [
      'Content-Type: multipart/report; report-type=feedback-report; boundary="arf"',
      "",
      "--arf",
      "Content-Type: text/plain",
      "",
      "Failure report",
      "--arf",
      "Content-Type: message/feedback-report",
      "",
      "Feedback-Type: auth-failure",
      "Auth-Failure: dmarc",
      "Reported-Domain: example.invalid",
      "--arf",
      "Content-Type: message/rfc822",
      "",
      "From: sender@example.invalid",
      "To: recipient@example.invalid",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<!DOCTYPE html><html><body>Hello</body></html>",
      "--arf--",
      "",
    ].join("\r\n");

    const decoded = await decodeMessage(arfWithHtmlOriginal);
    expect(decoded.reports).toHaveLength(1);
    expect(decoded.reports[0]?.reportType).toBe("dmarc-failure");
    expect(decoded.reports[0]?.error).toBeNull();

    // JSON TLS-RPT containing DOCTYPE text inside a string value must unwrap cleanly (raw and gzipped).
    const tlsJsonWithDoctype = encoder.encode(
      JSON.stringify({
        "organization-name": "<!DOCTYPE Example>",
        "date-range": {
          "start-datetime": "2026-08-17T00:00:00Z",
          "end-datetime": "2026-08-17T23:59:59Z",
        },
        "contact-info": "postmaster@example.invalid",
        "report-id": "synthetic-tls-doctype-001",
        policies: [
          {
            policy: {
              "policy-type": "no-policy-found",
              "policy-domain": "example.invalid",
            },
            summary: {
              "total-successful-session-count": 1,
              "total-failure-session-count": 0,
            },
          },
        ],
      }),
    );
    const rawLeaves = await unwrapPayload(tlsJsonWithDoctype);
    expect(rawLeaves).toHaveLength(1);
    expect(rawLeaves[0]?.format).toBe("json");

    const gzipLeaves = await unwrapPayload(gzipSync(tlsJsonWithDoctype));
    expect(gzipLeaves).toHaveLength(1);
    expect(gzipLeaves[0]?.format).toBe("json");

    // XML DOCTYPE/ENTITY declarations remain strictly rejected.
    await expect(
      unwrapPayload(
        gzipSync(encoder.encode('<?xml version="1.0"?><!DOCTYPE feedback><feedback/>')),
      ),
    ).rejects.toMatchObject({
      kind: "malformed-input",
      code: "doctype-or-entity",
    });
  });

  it("detects namespaced, uppercase, commented, and UTF-8 BOM XML magic and relaxed redacted ARF", () => {
    expect(
      detectFormat(
        encoder.encode('<ns:feedback xmlns:ns="urn:ietf:params:xml:ns:dmarc-2.0"></ns:feedback>'),
      ),
    ).toBe("xml");
    expect(detectFormat(encoder.encode("<FEEDBACK><report_metadata/></FEEDBACK>"))).toBe("xml");
    expect(detectFormat(encoder.encode("<!-- leading comment -->\n<feedback/>"))).toBe("xml");
    const bomBytes = encoder.encode("\uFEFF<!-- lead --><ns:feedback/>");
    expect(detectFormat(bomBytes)).toBe("xml");

    expect(
      disambiguateReport({
        bytes: encoder.encode(
          '<ns:feedback xmlns:ns="urn:ietf:params:xml:ns:dmarc-2.0"><ns:report_metadata/><ns:policy_published/></ns:feedback>',
        ),
      }).reportType,
    ).toBe("dmarc-aggregate");

    expect(
      disambiguateReport({
        bytes: encoder.encode(
          "Feedback-Type: auth-failure\r\nAuth-Failure: dmarc\r\nReported-Domain: example.invalid\r\n",
        ),
      }).reportType,
    ).toBe("dmarc-failure");
  });
});

function base64Encode(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let result = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1] ?? 0;
    const third = bytes[index + 2] ?? 0;
    const value = (first << 16) | (second << 8) | third;
    result += alphabet.charAt((value >>> 18) & 63);
    result += alphabet.charAt((value >>> 12) & 63);
    result += index + 1 < bytes.length ? alphabet.charAt((value >>> 6) & 63) : "=";
    result += index + 2 < bytes.length ? alphabet.charAt(value & 63) : "=";
  }
  return result;
}
