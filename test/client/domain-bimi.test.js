import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DomainBimiPage, { domainHostedBimiHref } from "../../src/client/domain-bimi.jsx";

describe("hosted BIMI domain section", () => {
  it("has the tenant-scoped API path and explains the validation boundary", () => {
    expect(domainHostedBimiHref("brand.example.invalid")).toBe(
      "/api/v1/domains/brand.example.invalid/hosted-bimi",
    );
    const markup = renderToStaticMarkup(
      createElement(DomainBimiPage, { domain: "brand.example.invalid" }),
    );
    expect(markup).toContain("Hosted BIMI for brand.example.invalid");
    expect(markup).toContain("validated before they are stored or served");
    expect(markup).not.toContain("Not yet available.");
  });
});
