import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DomainSubdomainsPage, {
  domainSubdomainsPath,
  SubdomainInventory,
  subdomainInventoryState,
} from "../../src/client/domain-subdomains.jsx";

describe("subdomain inventory domain section", () => {
  it("uses the exact encoded subdomain inventory route", () => {
    expect(domainSubdomainsPath("example.invalid/path")).toBe(
      "/api/v1/subdomains?policyDomain=example.invalid%2Fpath",
    );
  });

  it("links monitored and unmonitored inventory rows without losing DNS coverage", () => {
    const data = subdomainInventoryState({
      policyDomain: "example.invalid",
      certificateTransparencyCoverage: "persisted-observations-only",
      inventoryTruncated: false,
      inventory: [
        {
          subdomain: "mail.example.invalid",
          monitored: true,
          provenance: ["report", "certificate-transparency"],
          firstObservedAt: "2026-08-23T10:00:00.000Z",
          lastObservedAt: "2026-08-24T10:00:00.000Z",
          coverage: {
            status: "ancestor-policy",
            policyDomain: "example.invalid",
          },
        },
        {
          subdomain: "unused.example.invalid",
          monitored: false,
          provenance: ["certificate-transparency"],
          firstObservedAt: "2026-08-24T11:00:00.000Z",
          lastObservedAt: "2026-08-24T11:00:00.000Z",
          coverage: { status: "uncovered", policyDomain: null },
        },
      ],
    });
    const markup = renderToStaticMarkup(
      createElement(SubdomainInventory, { data, domain: "example.invalid" }),
    );

    expect(markup).toContain('href="/domains/mail.example.invalid"');
    expect(markup).toContain("Monitored domain");
    expect(markup).not.toContain('href="/domains/new?domain=mail.example.invalid"');
    expect(markup).toContain('href="/domains/new?domain=unused.example.invalid"');
    expect(markup).toContain("Report evidence");
    expect(markup).toContain("Certificate transparency observation");
    expect(markup).toContain("Inherited policy verified at example.invalid");
    expect(markup).toContain("No effective policy found by the bounded DNS tree walk");
    expect(markup).toContain("/domains/example.invalid/lockdown?subdomain=unused.example.invalid");
    expect(markup).toContain("Persisted certificate observations are not a complete CT census");
    expect(markup).not.toContain("data-wave24-stub");
    expect(
      renderToStaticMarkup(createElement(DomainSubdomainsPage, { domain: "example.invalid" })),
    ).toContain('data-v2-list="subdomains"');
  });

  it("rejects an inventory that labels unknown provenance or coverage as fact", () => {
    expect(
      subdomainInventoryState({
        policyDomain: "example.invalid",
        certificateTransparencyCoverage: "complete-census",
        inventoryTruncated: false,
        inventory: [],
      }),
    ).toBeNull();
  });

  it("keeps invalid inventory responses separate from a valid empty inventory", () => {
    const invalid = renderToStaticMarkup(
      createElement(SubdomainInventory, {
        data: null,
        domain: "example.invalid",
        onRetry: () => undefined,
      }),
    );
    const empty = renderToStaticMarkup(
      createElement(SubdomainInventory, {
        data: subdomainInventoryState({
          policyDomain: "example.invalid",
          certificateTransparencyCoverage: "persisted-observations-only",
          inventoryTruncated: false,
          inventory: [],
        }),
        domain: "example.invalid",
      }),
    );

    expect(invalid).toContain("Subdomain inventory could not be read");
    expect(invalid).toContain('aria-label="Try again to load subdomain inventory"');
    expect(invalid).not.toContain("No subdomains observed");
    expect(empty).toContain("No subdomains observed");
    expect(empty).not.toContain("could not be read");
  });
});
