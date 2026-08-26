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
    const message = await renderWave28Population({
      kind,
      domain: FIXTURE_DOMAIN,
      sourceIp,
      reportId: `wave28-${kind}-test`,
    });

    expect(message).not.toContain("__WAVE28_");
    expect(message).toContain("@example.invalid");
    const decoded = await decodeMessage(new TextEncoder().encode(message));
    expect(decoded.mime.ok).toBe(true);
    expect(decoded.reports).toHaveLength(1);
    const payload = decoded.reports[0]?.payload;
    expect(decoded.reports[0]?.reportType).toBe("dmarc-aggregate");
    expect(payload).not.toBeNull();
    if (payload === null || payload === undefined) throw new Error("Aggregate payload missing.");

    const parsed = parseAggregateReport(payload.bytes);
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.policyPublished.domain).toBe(FIXTURE_DOMAIN);
    expect(parsed.data?.records).toHaveLength(1);
    expect(parsed.data?.records[0]?.row).toMatchObject({
      sourceIp,
      count,
      policyEvaluated: { dkim, spf },
    });
  });

  it.each([
    { kind: "forwarded", domain: "not a domain", sourceIp: "192.0.2.53", reportId: "wave28-test" },
    { kind: "forwarded", domain: FIXTURE_DOMAIN, sourceIp: "not-an-ip", reportId: "wave28-test" },
    { kind: "forwarded", domain: FIXTURE_DOMAIN, sourceIp: "192.0.2.53", reportId: "unsafe-id" },
  ])("rejects unsafe runtime values: %o", async (options) => {
    await expect(renderWave28Population(options)).rejects.toThrow();
  });
});
