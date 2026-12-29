import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DomainLockdownPage, {
  LockdownGuide,
  lockdownPath,
  lockdownResponse,
} from "../../src/client/domain-lockdown.jsx";

describe("non-sending lockdown section", () => {
  it("uses one encoded domain request and validates its domain boundary", () => {
    expect(lockdownPath("example.invalid/path")).toBe(
      "/api/v1/lockdown?policyDomain=example.invalid%2Fpath",
    );
    expect(lockdownResponse(response(), "example.invalid")).not.toBeNull();
    expect(lockdownResponse(response(), "other.invalid")).toBeNull();
  });

  it("renders generated records, verification, and rollback without a publication action", () => {
    const markup = renderToStaticMarkup(
      createElement(LockdownGuide, {
        guide: response().data,
        busy: false,
        onVerify: () => {},
      }),
    );

    expect(markup).toContain("v=spf1 -all");
    expect(markup).toContain("v=DMARC1; p=reject; sp=reject; np=reject");
    expect(markup).toContain("0 .");
    expect(markup).toContain("Publish these values in your DNS provider");
    expect(markup).toContain("Verify lockdown now");
    expect(markup).toContain("Locked down");
    expect(markup).toContain('data-status="ok"');
    expect(markup).toContain("Safe rollback before this domain sends again");
    expect(markup).toContain("disabled by default");
    expect(markup).not.toMatch(/<button[^>]*>Publish/u);
    expect(markup).not.toContain("data-wave24-stub");
  });

  it("links the lockdown context to an add form for a valid child name", () => {
    const renderLockdown = (search) =>
      renderToStaticMarkup(
        createElement(DomainLockdownPage, { domain: "example.invalid", search }),
      );
    expect(renderLockdown("?subdomain=mail.example.invalid")).toContain(
      'href="/domains/new?domain=mail.example.invalid"',
    );
    expect(renderLockdown("?subdomain=not%20a%20domain.example.invalid")).not.toContain(
      'aria-label="Subdomain lockdown context"',
    );
  });

  it("keeps the route real while the initial tenant read is loading", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainLockdownPage, { domain: "example.invalid" }),
    );
    expect(markup).toContain('data-screen="domain-lockdown"');
    expect(markup).toContain('data-v2-editor="domain-lockdown"');
    expect(markup).not.toContain("data-wave24-stub");
  });
});

function response() {
  return {
    status: "ok",
    data: {
      policyDomain: "example.invalid",
      eligible: true,
      publicationMode: "instructions-only",
      records: [
        {
          kind: "mx-null",
          name: "example.invalid",
          type: "MX",
          value: "0 .",
          instruction: "Publish as the only MX record.",
        },
        {
          kind: "spf",
          name: "example.invalid",
          type: "TXT",
          value: "v=spf1 -all",
          instruction: "Authorise no sender.",
        },
        {
          kind: "dmarc",
          name: "_dmarc.example.invalid",
          type: "TXT",
          value:
            "v=DMARC1; p=reject; sp=reject; np=reject; rua=mailto:aggregate@reports.example.invalid",
          instruction: "Reject domain and subdomain mail.",
        },
      ],
      verification: {
        status: "locked",
        checkedAt: "2026-08-24T12:00:00.000Z",
        observedMessageCount: 0,
        records: [],
      },
      alerting: { ruleType: "lockdown-drift", enabledByDefault: false },
      rollback: [
        "Confirm every legitimate sending service before changing DNS.",
        "Replace the null MX before receiving mail.",
      ],
    },
  };
}
