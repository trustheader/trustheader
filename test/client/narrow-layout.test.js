import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import Overview from "../../src/features/overview/overview.jsx";

const styles = readFileSync(new URL("../../src/client/foundation.css", import.meta.url), "utf8");

describe("narrow viewport layout contracts", () => {
  it("gives the domain grid and source rows one bounded track at narrow widths", () => {
    expect(styles).toMatch(
      /@media \(max-width: 63\.999rem\)[\s\S]*?\.domain-setup-grid\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/u,
    );
    expect(styles).toMatch(
      /@media \(max-width: 39\.999rem\)[\s\S]*?\[data-screen="sources"\][\s\S]*?article > div\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/u,
    );
  });

  it("lets the breadcrumb shrink without moving header actions outside the viewport", () => {
    expect(styles).toMatch(
      /@media \(max-width: 39\.999rem\)[\s\S]*?\.breadcrumb\s*\{[^}]*flex: 1 1 auto/u,
    );
    expect(styles).toMatch(
      /@media \(max-width: 39\.999rem\)[\s\S]*?\.header-actions\s*\{[^}]*flex: 0 0 auto/u,
    );
  });

  it("wraps assessment target records inside their finding card", () => {
    expect(styles).toMatch(
      /\.assessment-finding code\s*\{[^}]*white-space: normal[^}]*overflow-wrap: anywhere/u,
    );
  });

  it("uses an owned overview statistics class instead of a fixed inline minimum", () => {
    const markup = renderToStaticMarkup(
      createElement(Overview, {
        overview: {
          monitoredDomains: 1,
          messageVolume: 1,
          alignedPassRate: 1,
          sendingSources: 1,
          attention: [],
          recentActivity: [],
          alignmentTrend: [],
        },
      }),
    );
    expect(markup).toMatch(/class="[^"]*\boverview-statistics-grid\b[^"]*"/u);
    expect(styles).toMatch(
      /@media \(max-width: 63\.999rem\)[\s\S]*?\.overview-statistics-grid\s*\{[^}]*grid-template-columns: repeat\(2,/u,
    );
  });
});
