import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  formatAssessmentScore,
  formatOperatorTimestamp,
  Timestamp,
} from "../../src/client/presentation.jsx";

const foundationStyles = readFileSync(
  new URL("../../src/client/foundation.css", import.meta.url),
  "utf8",
);
const reportsSource = readFileSync(
  new URL("../../src/client/reports.jsx", import.meta.url),
  "utf8",
);
const diagnosticsSource = readFileSync(
  new URL("../../src/client/diagnostics.jsx", import.meta.url),
  "utf8",
);
const assessmentSource = readFileSync(
  new URL("../../src/features/assessments/assessment-surface.jsx", import.meta.url),
  "utf8",
);

describe("operator presentation contracts", () => {
  it("uses one minute-precision absolute UTC timestamp presentation", () => {
    expect(formatOperatorTimestamp("2026-08-24T21:07:33.123Z")).toBe("24 Aug 2026, 21:07 UTC");
    expect(formatOperatorTimestamp("2026-09-01T12:01:33.123Z")).toBe("01 Sep 2026, 12:01 UTC");
    expect(formatOperatorTimestamp("not-a-timestamp")).toBe("not-a-timestamp");

    const markup = renderToStaticMarkup(
      createElement(Timestamp, { value: "2026-08-24T21:07:33.123Z" }),
    );
    expect(markup).toContain('data-presentation="timestamp"');
    expect(markup).toContain('dateTime="2026-08-24T21:07:33.123Z"');
    expect(markup).toContain("24 Aug 2026, 21:07 UTC");
  });

  it("rounds assessment scores to operator-appropriate whole points", () => {
    expect(formatAssessmentScore(76.97)).toBe("77");
    expect(formatAssessmentScore(-0.6, { signed: true })).toBe("-1");
    expect(formatAssessmentScore(0.4, { signed: true })).toBe("0");
    expect(assessmentSource).not.toContain("score.toFixed(2)");
  });

  it("reserves underlining for explicit inline links and styles file controls", () => {
    expect(foundationStyles).toMatch(/\.main-content a\s*\{[^}]*text-decoration: none/u);
    expect(foundationStyles).toMatch(/\.main-content a\.inline-link\s*\{[^}]*underline/u);
    expect(foundationStyles).toMatch(/input\[type="file"\]\)?::file-selector-button/u);
  });

  it("uses operator language for report and diagnostics KPI labels", () => {
    expect(reportsSource).toContain('label="Unresolved report items"');
    expect(reportsSource).not.toContain("Domain-keyed unresolved payloads shown");
    expect(diagnosticsSource).toContain("Received items matched to monitored domains");
    expect(diagnosticsSource).not.toContain("Tenant-attributed received payloads");
  });
});
