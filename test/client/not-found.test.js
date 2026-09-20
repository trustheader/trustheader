import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import NotFoundPage from "../../src/client/not-found.jsx";

it("renders an accessible not-found state with a route home", () => {
  const markup = renderToStaticMarkup(createElement(NotFoundPage));

  expect(markup).toContain('data-screen="not-found"');
  expect(markup).toContain("Page not found");
  expect(markup).toContain('href="/"');
  expect(markup).toContain("Return to overview");
  expect(markup).toContain(
    "font-mono text-2xs font-medium tracking-label text-ink-muted uppercase",
  );
  // `border-border-strong` normalised to `border-strong` in the calloutClass sweep. Same colour:
  // the theme sets `--color-strong: var(--color-border-strong)`.
  expect(markup).toContain("border-l-2 border-strong bg-surface");
  expect(markup).toContain("bg-accent");
  // Was `text-on-accent`, which names no token, so the link label rendered with no colour against
  // the accent background. The theme's token for this is `fg-on-accent`. Asserting a class string
  // cannot catch that on its own; theme-token-resolution.test.js checks resolution.
  expect(markup).toContain("text-fg-on-accent");
  expect(markup).not.toContain("eyebrow");
  expect(markup).not.toContain("button-primary");
  expect(markup).not.toContain("data-wave24-stub");
});
