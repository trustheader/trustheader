import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DomainDkimKeysPage, {
  dkimKeysHref,
  DkimKeyObservationList,
  DualSelectorRotationGuidance,
} from "../../src/client/domain-dkim-keys.jsx";

describe("DKIM key history domain section", () => {
  it("uses an encoded tenant-scoped domain query", () => {
    expect(dkimKeysHref("example.invalid/path")).toBe(
      "/api/v1/dkim-keys?policyDomain=example.invalid%2Fpath",
    );
  });

  it("renders age, provider-managed status, and dual-selector guidance without the Wave 24 stub", () => {
    const markup = renderToStaticMarkup(
      createElement(DkimKeyObservationList, {
        domain: "example.invalid",
        keys: [
          {
            selector: "mail-2026",
            lookupName: "mail-2026._domainkey.example.invalid",
            firstObservedAt: "2025-01-01T00:00:00.000Z",
            lastObservedAt: "2026-08-01T00:00:00.000Z",
            lastChangedAt: "2026-03-01T00:00:00.000Z",
            ageDays: 577,
            ageGuidance: "provider-managed",
            providerManaged: true,
            cnameTarget: "selector.provider.invalid",
            rotations: [{ at: "2026-03-01T00:00:00.000Z" }],
          },
        ],
      }),
    );
    const guidance = renderToStaticMarkup(createElement(DualSelectorRotationGuidance));
    const page = renderToStaticMarkup(
      createElement(DomainDkimKeysPage, { domain: "example.invalid" }),
    );

    expect(markup).toContain("Key age");
    expect(markup).toContain("577 days");
    expect(markup).toContain("Provider-managed CNAME delegation");
    expect(markup).toContain('data-dkim-age-guidance="provider-managed"');
    expect(guidance).toContain("Sign with both selectors during the overlap.");
    expect(guidance).toContain("after mail already in flight has cleared");
    expect(page).toContain('data-screen="domain-dkim-keys"');
    expect(page).not.toContain("data-wave24-stub");
  });
});
