import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import DomainHostedSpfPage, {
  HostedSpfState,
  hostedSpfHref,
  loadHostedSpf,
} from "../../src/client/domain-hosted-spf.jsx";

const DOMAIN = "example.invalid";
const TARGET = "h-0123456789abcdef01234567._spf.reports.example.invalid";
const ACTIVE_VALUE = "v=spf1 ip4:192.0.2.0/24 ip6:2001:db8::/32 -all";
const PARENT_VALUE = `v=spf1 include:sender.example.invalid include:${TARGET} ~all`;

describe("wave 57 hosted SPF console", () => {
  it("builds the authenticated domain endpoint with one encoded path", () => {
    expect(hostedSpfHref("Example.Invalid/path")).toBe(
      "/api/v1/domains/Example.Invalid%2Fpath/hosted-spf",
    );
  });

  it("loads the API envelope and rejects a non-OK or malformed response", async () => {
    const request = vi.fn(async (path, options) => {
      expect(path).toBe(`/api/v1/domains/${DOMAIN}/hosted-spf`);
      expect(options).toMatchObject({ headers: { accept: "application/json" } });
      return new Response(
        JSON.stringify({ apiVersion: "v1", status: "ok", data: activeProjection() }),
        { headers: { "content-type": "application/json" } },
      );
    });

    await expect(loadHostedSpf(` ${DOMAIN} `, request)).resolves.toEqual(activeProjection());

    await expect(
      loadHostedSpf(
        DOMAIN,
        async () =>
          new Response(
            JSON.stringify({ status: "error", error: { message: "backend unavailable" } }),
            {
              status: 503,
              headers: { "content-type": "application/json" },
            },
          ),
      ),
    ).rejects.toThrow("backend unavailable");

    await expect(
      loadHostedSpf(
        DOMAIN,
        async () =>
          new Response(
            JSON.stringify({ apiVersion: "v1", status: "ok", data: { state: "unknown" } }),
            {
              headers: { "content-type": "application/json" },
            },
          ),
      ),
    ).rejects.toThrow("Hosted SPF response was invalid");
  });

  it("renders an explicit unconfigured response from the API", () => {
    const markup = renderToStaticMarkup(
      createElement(HostedSpfState, {
        domain: DOMAIN,
        data: { state: "absent", policyDomain: DOMAIN },
      }),
    );

    expect(markup).toContain('data-hosted-spf-status="absent"');
    expect(markup).toContain("Hosted SPF is not configured");
    expect(markup).toContain(`No hosted target is active for ${DOMAIN}.`);
    expect(markup).not.toContain("Hosted SPF is active");
    expect(markup).not.toContain("DNS configuration was verified");
  });

  it("renders active state, the packed tail record, and the warning lookup band", () => {
    const markup = renderToStaticMarkup(
      createElement(HostedSpfState, { domain: DOMAIN, data: activeProjection() }),
    );

    expect(markup).toContain('data-hosted-spf-status="active"');
    expect(markup).toContain("Hosted SPF is active");
    expect(markup).toContain(TARGET);
    expect(markup).toContain(ACTIVE_VALUE);
    expect(markup).toContain(PARENT_VALUE);
    expect(markup).toContain('data-lookup-band="warn"');
    expect(markup).toContain('data-lookup-budget="9/10"');
    expect(markup).toContain("9 of 10 SPF lookups used");
    expect(markup).toContain("Warning band");
    expect(markup).not.toContain("Hosted SPF is not configured");
  });

  it("keeps the budget bands accurate through the ten-lookup ceiling", () => {
    const okMarkup = renderToStaticMarkup(
      createElement(HostedSpfState, {
        domain: DOMAIN,
        data: activeProjection({ lookupCountBefore: 7, lookupCountAfter: 8 }),
      }),
    );
    const warningMarkup = renderToStaticMarkup(
      createElement(HostedSpfState, {
        domain: DOMAIN,
        data: activeProjection({ lookupCountBefore: 9, lookupCountAfter: 10 }),
      }),
    );
    const failMarkup = renderToStaticMarkup(
      createElement(HostedSpfState, {
        domain: DOMAIN,
        data: activeProjection({ lookupCountBefore: 10, lookupCountAfter: 11 }),
      }),
    );

    expect(okMarkup).toContain('data-lookup-band="ok"');
    expect(okMarkup).toContain("8 of 10 SPF lookups used");
    expect(warningMarkup).toContain('data-lookup-band="warn"');
    expect(warningMarkup).toContain('data-lookup-budget="10/10"');
    expect(warningMarkup).toContain("10 of 10 SPF lookups used");
    expect(warningMarkup).toContain("Warning band");
    expect(warningMarkup).toContain("no additional lookup remains");
    expect(failMarkup).toContain('data-lookup-band="fail"');
    expect(failMarkup).toContain('data-lookup-budget="11/10"');
    expect(failMarkup).toContain("11 of 10 SPF lookups used");
    expect(failMarkup).toContain("Failure band");
    expect(failMarkup).toContain("The SPF lookup ceiling has been reached");
  });

  it("shows pending verification and keeps the last active value visible", () => {
    const markup = renderToStaticMarkup(
      createElement(HostedSpfState, {
        domain: DOMAIN,
        data: activeProjection({
          status: "pending",
          pendingAgeSeconds: 3_600,
          activeRevisionId: "01J00000000000000000000000",
        }),
      }),
    );

    expect(markup).toContain('data-hosted-spf-status="pending"');
    expect(markup).toContain("Hosted SPF change is pending verification");
    expect(markup).toContain("1 hour");
    expect(markup).toContain(ACTIVE_VALUE);
    expect(markup).not.toContain("Hosted SPF is active");
  });

  it("renders a typed load error instead of an empty success state", () => {
    const markup = renderToStaticMarkup(
      createElement(HostedSpfState, {
        domain: DOMAIN,
        onRetry: vi.fn(),
        state: { status: "error", message: "Hosted SPF data could not be loaded." },
      }),
    );

    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Hosted SPF data could not be loaded.");
    expect(markup).toContain("Try again");
    expect(markup).not.toContain("Hosted SPF is not configured");
  });

  it("keeps the page marker available for the domain-section route", () => {
    const markup = renderToStaticMarkup(createElement(DomainHostedSpfPage, { domain: DOMAIN }));
    expect(markup).toContain('data-screen="domain-hosted-spf"');
    expect(markup).toContain('data-v2-editor="hosted-spf"');
  });

  it("offers staged exit on configured views and renders the portable record and cleanup date when staged", () => {
    const available = renderToStaticMarkup(
      createElement(HostedSpfState, { domain: DOMAIN, data: activeProjection() }),
    );
    expect(available).toContain('data-hosted-spf-exit="available"');
    expect(available).toContain("Stage hosted SPF exit");

    const staged = renderToStaticMarkup(
      createElement(HostedSpfState, {
        domain: DOMAIN,
        data: activeProjection({
          stagedExit: {
            portableRecord: ACTIVE_VALUE,
            cleanupAfter: "2026-10-14T12:00:00.000Z",
          },
        }),
      }),
    );
    expect(staged).toContain('data-hosted-spf-exit="staged"');
    expect(staged).toContain("data-hosted-spf-cleanup-after");
    expect(staged).toContain("2026-10-14T12:00:00.000Z");
    expect(staged).toContain(ACTIVE_VALUE);

    const noActiveRevision = renderToStaticMarkup(
      createElement(HostedSpfState, {
        domain: DOMAIN,
        data: activeProjection({ status: "failed", activeRevisionId: null }),
      }),
    );
    expect(noActiveRevision).not.toContain("Stage hosted SPF exit");
  });
});

function activeProjection(overrides = {}) {
  return {
    policyDomain: DOMAIN,
    targetName: TARGET,
    status: "active",
    failureCode: null,
    activeRevisionId: "01J00000000000000000000000",
    txtValue: ACTIVE_VALUE,
    parentSpfAfter: PARENT_VALUE,
    lastVerifiedAt: "2026-09-14T12:00:00.000Z",
    sourceCidrs: ["192.0.2.0/24", "2001:db8::/32"],
    sourceCount: 2,
    packedLength: ACTIVE_VALUE.length,
    lookupCountBefore: 8,
    lookupCountAfter: 9,
    voidLookupCount: 1,
    pendingAgeSeconds: null,
    ...overrides,
  };
}
