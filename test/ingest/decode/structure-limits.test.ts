import { gzipSync } from "fflate";
import { describe, expect, it } from "vitest";

import { RECEIPT_INGEST_BUDGET_LIMITS, ReceiptIngestBudget } from "../../../src/ingest/budget";
import { decodeMessage } from "../../../src/ingest/decode";
import { disambiguateReport } from "../../../src/ingest/decode/disambiguate";
import {
  MAX_JSON_DEPTH,
  MAX_JSON_STRUCTURAL_TOKENS,
  MAX_XML_ATTRIBUTES_PER_ELEMENT,
  MAX_XML_DEPTH,
  MAX_XML_ELEMENTS,
} from "../../../src/ingest/decode/hardening";
import { parseTlsRptReport } from "../../../src/ingest/parse/tlsrpt";
import { decodeDirectArchiveBytes } from "../../../src/storage/report-processor";

const encoder = new TextEncoder();
const XML = '<?xml version="1.0"?>';
const nestedXml = (depth: number): string => XML + "<a>".repeat(depth) + "</a>".repeat(depth);
const wideXml = (elements: number): string => `${XML}<a>${"<b/>".repeat(elements - 1)}</a>`;
const attributesXml = (count: number): string =>
  `${XML}<a ${Array.from({ length: count }, (_, index) => `b${String(index)}=""`).join(" ")}/>`;
const nestedJson = (depth: number): string =>
  `{"a":${"[".repeat(depth - 1)}${"]".repeat(depth - 1)}}`;
const wideJson = (tokens: number): string => `{"a":[${"0,".repeat(tokens - 2)}0]}`;

describe("structure limits during report type detection", () => {
  it.each([
    ["XML depth", nestedXml(MAX_XML_DEPTH), nestedXml(MAX_XML_DEPTH + 1)],
    ["XML elements", wideXml(MAX_XML_ELEMENTS), wideXml(MAX_XML_ELEMENTS + 1)],
    [
      "XML attributes",
      attributesXml(MAX_XML_ATTRIBUTES_PER_ELEMENT),
      attributesXml(MAX_XML_ATTRIBUTES_PER_ELEMENT + 1),
    ],
    ["JSON depth", nestedJson(MAX_JSON_DEPTH), nestedJson(MAX_JSON_DEPTH + 1)],
    [
      "JSON structure",
      wideJson(MAX_JSON_STRUCTURAL_TOKENS),
      wideJson(MAX_JSON_STRUCTURAL_TOKENS + 1),
    ],
  ])("accepts %s at the limit and rejects one more", (_name, atLimit, overLimit) => {
    expect(disambiguateReport({ bytes: encoder.encode(atLimit) }).reportType).toBe("unknown");
    expect(() => disambiguateReport({ bytes: encoder.encode(overLimit) })).toThrow(
      expect.objectContaining({
        kind: "malformed-input",
        code: "structure-limit-exceeded",
      }),
    );
  });

  it("does not count brackets and commas inside JSON strings", () => {
    const text = JSON.stringify({
      a: `\\" ${"[{,".repeat(MAX_JSON_STRUCTURAL_TOKENS)}`,
    });
    expect(disambiguateReport({ bytes: encoder.encode(text) }).reportType).toBe("unknown");
  });

  it("rejects compressed deep XML on the HTTPS and mail paths", async () => {
    // Before the limit this took minutes of CPU, so a regression shows as a timeout.
    const compressed = gzipSync(encoder.encode(XML + "<a>".repeat(1_000_000)));
    await expect(
      decodeDirectArchiveBytes(
        compressed,
        "report.json.gz",
        8 * 1024 * 1024,
        new ReceiptIngestBudget(),
      ),
    ).rejects.toMatchObject({ code: "structure-limit-exceeded" });

    const message = [
      "Content-Type: application/gzip",
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="report.xml.gz"',
      "",
      Buffer.from(compressed).toString("base64"),
    ].join("\r\n");
    const decoded = await decodeMessage(message);
    expect(decoded.reports.map((report) => report.error?.code)).toEqual([
      "structure-limit-exceeded",
    ]);
  });

  it("applies the JSON limit when the TLS report parser is called directly", () => {
    expect(parseTlsRptReport(nestedJson(MAX_JSON_DEPTH + 1))).toMatchObject({
      ok: false,
    });
  });

  it("rejects a message with more body lines than the receipt budget", async () => {
    const message = `Content-Type: text/plain\n\n${"\n".repeat(RECEIPT_INGEST_BUDGET_LIMITS.mimeBodyLines + 1)}`;
    const decoded = await decodeMessage(message);
    expect(decoded.reports[0]?.error).toMatchObject({
      code: "cardinality-budget-exceeded",
      dimension: "mimeBodyLines",
    });
  });
});
