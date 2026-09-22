import { readFileSync } from "node:fs";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import AppShell from "../../src/client/app-shell.jsx";

const mainSource = readFileSync(new URL("../../src/client/main.jsx", import.meta.url), "utf8");

describe("Wave 57 inbound navigation", () => {
  it("records the production visibility decision at the application entrypoint", () => {
    const appShellInvocation = mainSource.match(/<AppShell[\s\S]*?\/>/u)?.[0];

    expect(appShellInvocation).toBeDefined();
    expect(appShellInvocation).toMatch(/inboundNavigationVisible=\{true\}/u);
  });

  it("keeps omitted visibility hidden while an explicit decision exposes the link", () => {
    const omitted = renderToStaticMarkup(createElement(AppShell, { pathname: "/" }));
    const enabled = renderToStaticMarkup(
      createElement(AppShell, { pathname: "/", inboundNavigationVisible: true }),
    );

    expect(omitted).not.toContain('href="/inbound"');
    expect(enabled.match(/href="\/inbound"/gu)).toHaveLength(1);
  });
});
