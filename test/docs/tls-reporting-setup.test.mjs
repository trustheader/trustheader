import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const read = (path) => readFileSync(path, "utf8");
const normalize = (text) => text.replace(/\s+/gu, " ");

const runbook = normalize(read("docs/runbooks/ingest-not-producing-reports.md"));
const selfHosting = normalize(read("docs/operators/self-hosting.md"));
const receivingReports = normalize(read("docs/ingest/receiving-reports.md"));
const tlsHttp = read("src/ingest/tlsrpt-http.ts");
const verificationSource = read("src/domains/verification.ts");

describe("TLS reporting verification and setup documentation", () => {
  it("keeps the ingest runbook accurate to what domain verification actually checks", () => {
    expect(verificationSource).toContain("tlsReportingStatusFromSnapshot");
    expect(runbook).toContain("POST /api/v1/domains/<customer-domain>/verify");
    expect(runbook).not.toContain(
      "If it names a missing or mismatched DMARC record, or a missing SMTP TLS reporting record",
    );
    expect(runbook).toContain("_dmarc.<customer-domain>");
    expect(runbook).toContain("tlsReporting");
    expect(runbook).toContain("_smtp._tls.<customer-domain>");
    expect(runbook).toMatch(/optional[^.]{0,160}incomplete/iu);
    expect(runbook).toContain("GET /api/v1/tls");
  });

  it("documents the _smtp._tls TXT record format and both HTTPS and mailto options in self-hosting", () => {
    expect(tlsHttp).toContain('TLSRPT_HTTPS_PATH = "/v1/tls"');
    expect(selfHosting).toContain("_smtp._tls.<monitored-domain>");
    expect(selfHosting).toContain("v=TLSRPTv1; rua=");
    expect(selfHosting).toContain("https://mta-sts.mail.example/v1/tls");
    expect(selfHosting).toContain("mailto:<report-address>");
    expect(selfHosting).toMatch(/RFC 8460[^.]{0,160}no external-destination/iu);
  });

  it("documents both HTTPS and mailto TLS-RPT delivery in receiving-reports", () => {
    expect(receivingReports).toContain("_smtp._tls.<domain>");
    expect(receivingReports).toContain("v=TLSRPTv1");
    expect(receivingReports).toContain("mailto:");
    expect(receivingReports).toContain("/v1/tls");
  });
});
