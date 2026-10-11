import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SelectorHealth } from "../../../src/features/assessments/assessment-surface.jsx";
import { projectSelectorHealth } from "../../../src/features/assessments/projection";

const at = "2026-08-18T00:00:00Z";
function evidence(selector, state, firstObservedAt = null) {
  return {
    selector,
    state,
    firstObservedAt,
    observedAt: at,
    answerCount: state === "ambiguous" ? 2 : 1,
    keyType: null,
    keyBits: null,
    isRevoked: false,
    isTestMode: false,
    flags: [],
    lastChangedAt: null,
    discoveredBy: "catalogue",
  };
}
function response(snapshots) {
  return projectSelectorHealth("example.invalid", [], [], [], snapshots);
}

describe("speculative DKIM selector visibility", () => {
  it("renders one real key row and summarizes catalogue misses without red failures", () => {
    const projected = response([evidence("real", "present", at), evidence("guess", "absent")]);
    expect(projected.selectors.find((item) => item.selector === "guess").dnsRecordMissing).toBe(
      false,
    );
    const html = renderToStaticMarkup(createElement(SelectorHealth, { response: projected }));
    expect(html).toContain("<code>real</code>");
    expect(html).not.toContain("<code>guess</code>");
    expect(html).toContain("1 catalogue-only selector probe");
    expect(html).not.toContain('data-alert="critical"');
  });

  it("retains ambiguous current and historical keys without calling historical misses failures", () => {
    const projected = response([
      evidence("ambiguous", "ambiguous"),
      evidence("retired", "absent", at),
    ]);
    const html = renderToStaticMarkup(createElement(SelectorHealth, { response: projected }));
    expect(html).toContain("<code>ambiguous</code>");
    expect(html).toContain("<code>retired</code>");
    expect(html).not.toContain("mail using this selector fails DKIM");
  });

  it("retains report-observed missing and invalid keys as failures", () => {
    const reports = ["missing", "invalid"].map((selector) => ({
      tenantId: "tenant-a",
      selector,
      sourceIp: "192.0.2.1",
      bucketDate: "2026-08-18",
      firstSeen: 1,
      lastSeen: 2,
      passMessages: 0,
      totalMessages: 1,
    }));
    const assessments = [
      {
        domain: "example.invalid",
        selector: "invalid",
        sourceIps: [],
        firstSeen: 1,
        lastSeen: 2,
        posture: "invalid",
        key: null,
        stale: false,
        detail: "Invalid key",
        remediation: null,
      },
    ];
    const projected = projectSelectorHealth(
      "example.invalid",
      reports,
      assessments,
      [],
      [evidence("missing", "absent")],
    );
    const html = renderToStaticMarkup(createElement(SelectorHealth, { response: projected }));
    expect(html).toContain("<code>missing</code>");
    expect(html).toContain("<code>invalid</code>");
    expect(html.match(/data-alert="critical"/g)).toHaveLength(2);
  });
});
