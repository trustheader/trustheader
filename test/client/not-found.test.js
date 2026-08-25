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
  expect(markup).not.toContain("data-wave24-stub");
});
