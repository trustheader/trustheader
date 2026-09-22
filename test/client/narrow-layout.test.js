import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import Overview from "../../src/features/overview/overview.jsx";

const styles = readFileSync(new URL("../../src/client/console.css", import.meta.url), "utf8");

describe("narrow viewport layout contracts", () => {
  it("lets the breadcrumb shrink without moving header actions outside the viewport", () => {
    expect(styles).toMatch(
      /@media \(max-width: 767px\)[\s\S]*?\.breadcrumb\s*\{[^}]*flex: 1 1 auto/u,
    );
    expect(styles).toMatch(
      /@media \(max-width: 767px\)[\s\S]*?\.header-actions\s*\{[^}]*flex: 0 0 auto/u,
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
    expect(markup).toContain("grid-cols-1 sm:grid-cols-2 lg:grid-cols-4");
  });
});
