import { describe, expect, it } from "vitest";
import { renderWave28Population } from "../../scripts/dev/render-wave28-population.mjs";
import { decodeMessage } from "../../src/ingest/decode/pipeline";
import { parseAggregateReport } from "../../src/ingest/parse/aggregate";

const FIXTURE_DOMAIN = "example.invalid";

describe("Wave 28 synthetic aggregate population renderer", () => {
  it.each([
    ["forwarded", "192.0.2.53", 84, "pass", "fail"],
    ["platform-remediation", "198.51.100.54", 41, "fail", "fail"],
  ])("renders and decodes the %s population shape", async (kind, sourceIp, count, dkim, spf) => {
    const reportId = `wave28${kind.replaceAll("-", "")}test`;
    const options = {
      kind,
      domain: FIXTURE_DOMAIN,
      sourceIp,
      reportId,
    };
    const message = await renderWave28Population(options);

    expect(message).not.toContain("__WAVE28_");
    expect(message).toContain("@example.invalid");
    expect(message).toContain('<feedback xmlns="urn:ietf:params:xml:ns:dmarc-2.0">');
    expect(message).not.toContain("<pct>");
    expect(message).not.toContain("Content-Type: application/xml");
    expect(message).not.toContain("Subject: Wave 28 synthetic aggregate population");
    expect(message).toContain(
      `Subject: Report Domain: ${FIXTURE_DOMAIN} Submitter: example.invalid Report-ID: <${reportId}>`,
    );
    expect(message).toContain("Content-Type: text/xml;");
    expect(message).toContain(
      `filename="example.invalid!${FIXTURE_DOMAIN}!1786924800!1787011200!${reportId}.xml"`,
    );
    const subjectReportId = message.match(/Subject: .* Report-ID: <([^>]+)>/u)?.[1];
    const filenameUniqueId = message.match(/!([A-Za-z0-9]+)\.xml"/u)?.[1];
    const xmlReportId = message.match(/<report_id>([^<]+)<\/report_id>/u)?.[1];
    expect([subjectReportId, filenameUniqueId, xmlReportId]).toEqual([
      reportId,
      reportId,
      reportId,
    ]);
    await expect(renderWave28Population(options)).resolves.toBe(message);
    const decoded = await decodeMessage(new TextEncoder().encode(message));
    expect(decoded.mime.ok).toBe(true);
    expect(decoded.reports).toHaveLength(1);
    const payload = decoded.reports[0]?.payload;
    expect(decoded.reports[0]?.reportType).toBe("dmarc-aggregate");
    expect(payload).not.toBeNull();
    if (payload === null || payload === undefined) throw new Error("Aggregate payload missing.");

    const parsed = parseAggregateReport(payload.bytes);
    expect(parsed.ok).toBe(true);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.data?.policyPublished.domain).toBe(FIXTURE_DOMAIN);
    expect(parsed.data?.records).toHaveLength(1);
    expect(parsed.data?.records[0]?.row).toMatchObject({
      sourceIp,
      count,
      policyEvaluated: { dkim, spf },
    });
  });

  it.each([
    { kind: "forwarded", domain: "not a domain", sourceIp: "192.0.2.53", reportId: "wave28test" },
    { kind: "forwarded", domain: FIXTURE_DOMAIN, sourceIp: "not-an-ip", reportId: "wave28test" },
    { kind: "forwarded", domain: FIXTURE_DOMAIN, sourceIp: "192.0.2.53", reportId: "unsafe-id" },
    {
      kind: "forwarded",
      domain: FIXTURE_DOMAIN,
      sourceIp: "192.0.2.53",
      reportId: "wave28a..b",
    },
    {
      kind: "forwarded",
      domain: FIXTURE_DOMAIN,
      sourceIp: "192.0.2.53",
      reportId: "wave28a.",
    },
    {
      kind: "forwarded",
      domain: FIXTURE_DOMAIN,
      sourceIp: "192.0.2.53",
      reportId: "wave28.a",
    },
    {
      kind: "forwarded",
      domain: FIXTURE_DOMAIN,
      sourceIp: "192.0.2.53",
      reportId: "wave28a_b",
    },
    {
      kind: "forwarded",
      domain: FIXTURE_DOMAIN,
      sourceIp: "192.0.2.53",
      reportId: "wave28a-b",
    },
  ])("rejects unsafe runtime values: %o", async (options) => {
    await expect(renderWave28Population(options)).rejects.toThrow();
  });
});
