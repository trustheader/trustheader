import { describe, expect, it } from "vitest";
import { renderWave31FailureProof } from "../../scripts/dev/render-wave31-failure-proof.mjs";
import { renderWave31Population } from "../../scripts/dev/render-wave31-population.mjs";
import { decodeMessage } from "../../src/ingest/decode/pipeline";
import { parseAggregateReport } from "../../src/ingest/parse/aggregate";
import { parseFailureReport } from "../../src/ingest/parse/failure";

const FIXTURE_DOMAIN = "fixture.example.invalid";

describe("Wave 31 controlled report renderers", () => {
  it.each([
    ["forwarded", "192.0.2.53", 84, "pass", "fail"],
    ["platform-remediation", "198.51.100.54", 41, "fail", "fail"],
  ])(
    "renders the operator-included %s aggregate shape",
    async (kind, sourceIp, count, dkim, spf) => {
      const reportId = `wave31${kind.replaceAll("-", "")}test`;
      const message = await renderWave31Population({
        kind,
        domain: FIXTURE_DOMAIN,
        sourceIp,
        reportId,
      });

      expect(message).not.toContain("__WAVE31_");
      expect(message).toContain("operator-included");
      expect(message).toContain("never authentically included");
      expect(message).toContain(`Report-ID: <${reportId}>`);
      const decoded = await decodeMessage(new TextEncoder().encode(message));
      expect(decoded.mime.ok).toBe(true);
      expect(decoded.reports).toHaveLength(1);
      expect(decoded.reports[0]?.reportType).toBe("dmarc-aggregate");
      const payload = decoded.reports[0]?.payload;
      if (payload === null || payload === undefined) throw new Error("Aggregate payload missing.");
      const parsed = parseAggregateReport(payload.bytes);
      expect(parsed).toMatchObject({ ok: true, warnings: [] });
      expect(parsed.data?.policyPublished.domain).toBe(FIXTURE_DOMAIN);
      expect(parsed.data?.records[0]?.row).toMatchObject({
        sourceIp,
        count,
        policyEvaluated: { dkim, spf },
      });
    },
  );

  it("renders a direct-only failure proof that parses without warnings", async () => {
    const message = await renderWave31FailureProof({
      domain: FIXTURE_DOMAIN,
      sourceIp: "2001:db8::31",
      reportId: "wave31failuretest",
    });

    expect(message).not.toContain("__WAVE31_");
    expect(message).toContain("operator-included");
    expect(message).toContain("never authentically included");
    const parsed = await parseFailureReport(message);
    expect(parsed).toMatchObject({
      ok: true,
      warnings: [],
      data: {
        feedbackType: "auth-failure",
        authFailure: ["dmarc"],
        reportedDomain: FIXTURE_DOMAIN,
        sourceIp: "2001:db8::31",
      },
    });
  });

  it.each([
    { kind: "forwarded", domain: "not a domain", sourceIp: "192.0.2.53", reportId: "wave31test" },
    { kind: "forwarded", domain: FIXTURE_DOMAIN, sourceIp: "not-an-ip", reportId: "wave31test" },
    { kind: "forwarded", domain: FIXTURE_DOMAIN, sourceIp: "192.0.2.53", reportId: "unsafe-id" },
    { kind: "forwarded", domain: FIXTURE_DOMAIN, sourceIp: "192.0.2.53", reportId: "wave31.a" },
  ])("rejects unsafe aggregate runtime values: %o", async (options) => {
    await expect(renderWave31Population(options)).rejects.toThrow();
  });
});
