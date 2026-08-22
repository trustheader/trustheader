import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Chart } from "../../src/client/chart.jsx";
import { buildComplianceTrendOption } from "../../src/client/compliance-trend.jsx";
import {
  Button,
  EmptyState,
  ErrorState,
  Explanation,
  nextTabIndex,
  Panel,
  Select,
  Skeleton,
  StatCard,
  StatusPill,
  Stepper,
  TabPanel,
  Tabs,
  TextField,
  Toggle,
} from "../../src/client/design-system.jsx";
import { readThemePreference, writeThemePreference } from "../../src/client/theme-preference.js";

const foundationStyles = readFileSync(
  new URL("../../src/client/foundation.css", import.meta.url),
  "utf8",
);

describe("TrustHeader design system", () => {
  it("renders a point-of-use explanation as a named native disclosure", () => {
    let markup = "";

    expect(() => {
      markup = renderToStaticMarkup(
        createElement(
          Explanation,
          { id: "alignment-help", summary: "What alignment means" },
          "For this domain, alignment shows whether authenticated mail uses its visible From domain.",
        ),
      );
    }).not.toThrow();

    expect(markup).toContain('<details class="explanation" id="alignment-help">');
    expect(markup).toContain(
      '<summary id="alignment-help-summary" aria-controls="alignment-help-content">',
    );
    expect(markup).toContain("What alignment means");
    expect(markup).toContain('<div class="explanation-content" id="alignment-help-content">');
    expect(markup).toContain("For this domain, alignment shows");
    expect(markup).not.toContain('tabindex="-1"');
    expect(markup).not.toContain("title=");
  });

  it("generates distinct relationships for multiple explanations", () => {
    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(
          Explanation,
          { summary: "What passing means" },
          "This domain's authenticated mail aligned.",
        ),
        createElement(
          Explanation,
          { summary: "What skipped means" },
          "This domain could not be checked, so this result is not scored.",
        ),
      ),
    );

    const controlledIds = [...markup.matchAll(/aria-controls="([^"]+)"/g)].map((match) => match[1]);

    expect(controlledIds).toHaveLength(2);
    expect(new Set(controlledIds).size).toBe(2);
    for (const controlledId of controlledIds) {
      expect(markup).toContain(`id="${controlledId}"`);
    }
  });

  it("keeps keyboard focus visible through the active theme token", () => {
    expect(foundationStyles).toMatch(
      /\.explanation > summary:focus-visible\s*{[^}]*outline: 3px solid var\(--focus\)/s,
    );
  });

  it("renders the component variants used by the product surfaces", () => {
    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(Panel, { variant: "flush" }, "Rows"),
        createElement(Button, { intent: "destructive" }, "Remove"),
        createElement(Button, { type: "submit" }, "Save"),
        createElement(Button, { as: "a", href: "/reports" }, "Reports"),
        createElement(StatCard, { label: "Reports", value: "42" }),
        createElement(StatusPill, { tone: "warn" }, "Needs review"),
        createElement(Tabs, {
          label: "Report views",
          activeId: "reports",
          tabs: [{ id: "reports", label: "Reports" }],
          onChange: () => {},
        }),
        createElement(TabPanel, { id: "reports", activeId: "reports" }, "Report rows"),
        createElement(Stepper, {
          steps: [{ title: "Add domain", description: "Choose a domain." }],
        }),
        createElement(EmptyState, { title: "No reports" }, "Add a domain."),
        createElement(ErrorState, { title: "Could not load" }, "Try again."),
        createElement(Skeleton, { shape: "row", count: 2 }),
        createElement(TextField, { label: "Domain", name: "domain" }),
        createElement(
          Select,
          { label: "Range", name: "range" },
          createElement("option", null, "30 days"),
        ),
        createElement(Toggle, {
          label: "Enabled",
          checked: true,
          onChange: () => {},
        }),
        createElement(Chart, { label: "Alignment trend", option: {} }),
      ),
    );

    expect(markup).toContain("panel-flush");
    expect(markup).toContain("button-destructive");
    expect(markup).toContain('<button class="button button-destructive" type="button">');
    expect(markup).toContain('<button class="button button-primary" type="submit">');
    expect(markup).toContain('<a class="button button-primary" href="/reports">');
    expect(markup).toContain("stat-card");
    expect(markup).toContain("status-pill-warn");
    expect(markup).toContain('aria-selected="true"');
    expect(markup).toContain('aria-controls="reports-panel"');
    expect(markup).toContain('aria-labelledby="reports-tab"');
    expect(markup).toContain("stepper");
    expect(markup).toContain("empty-state");
    expect(markup).toContain("error-state");
    expect(markup.match(/skeleton-row/g)).toHaveLength(2);
    expect(markup).toContain('name="domain"');
    expect(markup).toContain('name="range"');
    expect(markup).toContain('role="switch"');
    expect(markup).toContain('aria-label="Alignment trend"');
  });

  it("moves through tabs with arrows, Home, and End", () => {
    expect(nextTabIndex("ArrowRight", 2, 3)).toBe(0);
    expect(nextTabIndex("ArrowLeft", 0, 3)).toBe(2);
    expect(nextTabIndex("Home", 2, 3)).toBe(0);
    expect(nextTabIndex("End", 0, 3)).toBe(2);
    expect(nextTabIndex("Enter", 1, 3)).toBe(null);
  });

  it("gives every status a visible glyph and visible label", () => {
    const markup = renderToStaticMarkup(createElement(StatusPill, { tone: "ember" }, "Mismatch"));

    expect(markup).toContain("status-pill-glyph");
    expect(markup).toContain("!");
    expect(markup).toContain("Mismatch");
  });

  it("persists only supported theme preferences", () => {
    const values = new Map();
    const storage = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    };

    expect(readThemePreference(storage)).toBe("system");
    writeThemePreference(storage, "dark");
    expect(readThemePreference(storage)).toBe("dark");
    values.set("trustheader-theme", "unexpected");
    expect(readThemePreference(storage)).toBe("system");
  });

  it("keeps an explicit reporting gap out of the chart series", () => {
    const option = buildComplianceTrendOption([
      {
        date: "2026-08-18",
        gap: true,
        alignedPassMessages: null,
        totalMessages: null,
        alignedPassRate: 100,
      },
    ]);

    expect(option.series[0].data).toEqual([null]);
  });
});
