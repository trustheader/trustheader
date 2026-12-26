import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const read = (path) => readFileSync(path, "utf8");
const normalize = (text) => text.replace(/\s+/gu, " ");

const selfHosting = read("docs/operators/self-hosting.md");
const section10Match = selfHosting.match(/## 10\. Verify ingest end to end[\s\S]*?(?=\n## 11\.)/u);
const section10Raw = section10Match?.[0] ?? "";
const section10 = normalize(section10Raw);

const dmarcFixture = read("test/fixtures/ingest/deviations/compressed-ipv6.xml");
const tlsFixture = read("test/fixtures/ingest/tlsrpt/registered-result-types.json");
const tlsHttp = read("src/ingest/tlsrpt-http.ts");
const reportProcessor = read("src/storage/report-processor.ts");

describe("self-hosting Section 10 synthetic ingest checks", () => {
  it("matches the checked-in fixture, HTTP admission status, and unmonitored triage code", () => {
    expect(dmarcFixture).toContain("<domain>example.invalid</domain>");
    expect(tlsFixture).toContain('"policy-domain": "example.invalid"');
    expect(tlsHttp).toContain("return response(201);");
    expect(reportProcessor).toContain('"unmonitored"');
    expect(reportProcessor).toContain('"unmonitored-domain"');
  });

  it("requires substituting an active monitored domain in both DMARC and TLS synthetic checks", () => {
    expect(section10Raw).not.toBe("");
    expect(section10).toContain("test/fixtures/ingest/deviations/compressed-ipv6.xml");
    expect(section10).toContain("example.invalid");
    expect(section10).toContain("<monitored-domain>");
    expect(section10).toMatch(
      /compressed-ipv6\.xml.{0,350}(?:replace|substitute|rewrite|sed)[\s\S]{0,160}<monitored-domain>/u,
    );
    expect(section10).toMatch(/policy-domain[\s\S]{0,180}<monitored-domain>/u);
    expect(section10).toContain("/v1/tls");
  });

  it("states explicitly that HTTP or email acceptance does not prove monitored-domain storage", () => {
    expect(section10).toContain("201");
    expect(section10).toMatch(
      /(?:acceptance|accepted|201)[^.]{0,220}does not (?:mean|prove)[^.]{0,160}(?:stored|monitored)/iu,
    );
    expect(section10).toContain("ingest_triage");
    expect(section10).toContain("unmonitored-domain");
  });

  it("shows operators how to inspect unmonitored and triage rows across D1 and real UI/API routes", () => {
    expect(section10).toMatch(/SELECT[\s\S]{0,160}FROM ingest_triage/u);
    expect(section10).toContain("policy_domain");
    expect(section10).toContain("error_code");
    expect(section10).toContain("reprocess_status");
    expect(section10).toContain("Monitoring → Reports");
    expect(section10).toContain("Needs triage");
    expect(section10).toContain("GET /api/v1/report-surface");
    expect(section10).toContain("GET /api/v1/diagnostics");
    expect(section10).not.toMatch(/tenant-wide.{0,60}unmonitored.{0,60}(?:tab|view|page|route)/iu);
  });
});
