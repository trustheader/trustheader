import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Button, Callout, FieldError } from "../../src/client/shell-primitives.jsx";

const callout = (props = {}, ...children) =>
  renderToStaticMarkup(createElement(Callout, props, ...children));

describe("Callout", () => {
  it("renders its children", () => {
    expect(callout({}, "Policy state")).toContain("Policy state");
  });

  it("renders the requested element and passes attributes through", () => {
    const markup = callout({
      as: "section",
      role: "status",
      "aria-label": "Policy state",
      "data-screen": "x",
    });
    expect(markup).toContain("<section");
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-label="Policy state"');
    expect(markup).toContain('data-screen="x"');
  });
});

describe("FieldError", () => {
  it("announces the supplied form error with an alert role", () => {
    const markup = renderToStaticMarkup(createElement(FieldError, {}, "Domain is required"));
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Domain is required");
  });
});

describe("Button", () => {
  it("is announced as a link when it goes to an address", () => {
    const link = renderToStaticMarkup(
      createElement(Button, { as: "a", href: "/reports/1/raw", download: true }, "Download"),
    );
    expect(link).toMatch(/^<a /u);
    expect(link).toContain('href="/reports/1/raw"');
    expect(link).not.toContain('role="button"');

    expect(renderToStaticMarkup(createElement(Button, {}, "Reprocess"))).toMatch(/^<button /u);
  });
});
