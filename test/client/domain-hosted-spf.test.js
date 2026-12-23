import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DomainHostedSpfPage, { HostedSpfState } from "../../src/client/domain-hosted-spf.jsx";

// As the page renders it, with the domain already trimmed.
function unconfigured(domain) {
  const policyDomain = domain.trim();
  return renderToStaticMarkup(
    createElement(HostedSpfState, {
      domain: policyDomain,
      data: { policyDomain, state: "absent" },
    }),
  );
}

describe("hosted SPF domain section", () => {
  it("does not call a domain unconfigured before its state is read", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainHostedSpfPage, { domain: "example.invalid" }),
    );

    expect(markup).toContain('data-screen="domain-hosted-spf"');
    expect(markup).toContain('data-v2-list="hosted-spf"');
    expect(markup).toContain('aria-label="Loading hosted SPF state"');
    expect(markup).not.toContain("Hosted SPF is not configured");
  });

  it("presents the literal unconfigured state without claiming live DNS configuration", () => {
    const markup = unconfigured("example.invalid");

    expect(markup).toContain("Hosted SPF is not configured");
    expect(markup).toContain("No hosted target is active for example.invalid.");
    expect(markup).not.toContain("DNS configuration was verified");
  });

  it("uses a readable fallback when the domain is empty or whitespace", () => {
    for (const domain of ["", "   "]) {
      const markup = unconfigured(domain);
      expect(markup).toContain("No hosted target is active for this domain.");
    }
  });
});
