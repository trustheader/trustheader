import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Button, FieldError } from "../../src/client/shell-primitives.jsx";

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
