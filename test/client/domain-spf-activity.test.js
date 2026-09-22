import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DomainSpfActivityPage, {
  SpfActivityResults,
  spfActivityHref,
} from "../../src/client/domain-spf-activity.jsx";

describe("SPF activity domain section", () => {
  it("encodes the selected domain and window", () => {
    expect(spfActivityHref("example.invalid/path", 90)).toBe(
      "/api/v1/spf-activity?policyDomain=example.invalid%2Fpath&rangeDays=90",
    );
  });

  it("renders absence caveats and preview-only pruning without a publish action", () => {
    const markup = renderToStaticMarkup(
      createElement(SpfActivityResults, {
        activity: {
          policyDomain: "example.invalid",
          rangeDays: 30,
          recordState: "valid",
          sourceRecord: "v=spf1 include:quiet.invalid -all",
          terms: [
            {
              id: "root:0",
              depth: 0,
              domain: "example.invalid",
              term: "include:quiet.invalid",
              kind: "include",
              evidence: "none-observed",
              messageCount: 0,
              entities: [],
              removableFromRoot: true,
            },
          ],
          caveats: [
            "No observed mail is absence of evidence, not proof that a sender is safe to remove.",
            "Low-volume and standby senders may not appear in this window.",
          ],
          prunePreview: {
            record: "v=spf1 -all",
            removedTerms: ["include:quiet.invalid"],
            publishes: false,
          },
        },
      }),
    );
    const page = renderToStaticMarkup(
      createElement(DomainSpfActivityPage, { domain: "example.invalid" }),
    );

    expect(markup).toContain("None observed in this window");
    expect(markup).toContain("<table");
    expect(markup).toContain(">SPF mechanism activity</caption>");
    expect(markup).toContain('scope="col"');
    expect(markup).toMatch(/absence of evidence/i);
    expect(markup).toMatch(/low-volume and standby/i);
    expect(markup).toContain("Preview only: nothing is published");
    expect(markup).not.toMatch(/>Publish</u);
    expect(page).toContain('data-screen="domain-spf-activity"');
    expect(page).toContain('data-v2-list="domain-spf-activity"');
    expect(page).not.toContain("data-wave24-stub");
  });
});
