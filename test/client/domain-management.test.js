import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  buildDomainMutationBody,
  canApplyDomainChange,
  copyValueForRecord,
  DomainAddOutcomes,
  DomainChangePreviewPanel,
  DomainDetail,
  DomainDetailLoadState,
  DomainHealthChip,
  DomainHealthIndicator,
  DomainList,
  default as DomainManagement,
  DomainRecommendation,
  delegationExitHref,
  domainHealthState,
  domainSurfaceHref,
  ExternalAuthorizationNotice,
  IngestModeDisclosure,
  loadDomainDetail,
  loadDomainList,
  MtastsPreview,
  needsManualVerification,
  parseBatchDomains,
} from "../../src/client/domain-management.jsx";
import { MtastsInitialPreparation } from "../../src/client/domain-management/detail.jsx";
import { DomainHeader } from "../../src/client/domain-management/header.jsx";
import { DOMAIN_SECTIONS } from "../../src/client/domain-sections.js";

describe("ingest mode disclosure", () => {
  it("shows side-by-side address patterns, mail destinations, and the inbound-mail consequence", () => {
    const markup = renderToStaticMarkup(
      createElement(IngestModeDisclosure, {
        domain: "example.invalid",
        open: true,
        onDismiss: () => {},
      }),
    );

    expect(markup).toContain("Central routing");
    expect(markup).toContain("Per-domain routing");
    expect(markup).toContain("r-example-invalid@your-reporting-domain");
    expect(markup).toContain("reports@example.invalid");
    expect(markup).toContain("Report mail lands at TrustHeader reporting mail");
    expect(markup).toContain("Report mail lands in your inbound mail");
    expect(markup).toContain("requires you to operate inbound mail");
    expect(markup).toContain("does not require you to operate inbound mail");
    expect(markup).toContain('aria-label="Close ingest mode explanation"');
    expect(markup).toContain('id="ingest-mode-explanation"');
  });
});

describe("delegation exit entry point", () => {
  it("links the selected domain to its encoded exit route from the shared strip", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainHeader, { domain: "customer.example.invalid", section: "exit" }),
    );

    expect(markup).toContain('href="/domains/customer.example.invalid/exit">Exit and portability');
    expect(markup).toContain('href="/domains">');
    expect(markup).toContain("Back to domains");
  });

  it("encodes domain labels before constructing the exit path", () => {
    expect(delegationExitHref("customer.example.invalid")).toBe(
      "/domains/customer.example.invalid/exit",
    );
    expect(delegationExitHref("customer.example.invalid/path")).toBe(
      "/domains/customer.example.invalid%2Fpath/exit",
    );
  });
});

describe("domain surface links", () => {
  it("keeps Reports and Assessments scoped to the selected encoded domain", () => {
    expect(domainSurfaceHref("reports", "customer.example.invalid")).toBe(
      "/reports?policyDomain=customer.example.invalid",
    );
    expect(domainSurfaceHref("assessments", "customer.example.invalid/path")).toBe(
      "/assessments?policyDomain=customer.example.invalid%2Fpath",
    );
  });
});

describe("domain management handoff structure", () => {
  it("renders the domain list as the primary view without the add form", () => {
    const markup = renderToStaticMarkup(createElement(DomainManagement));

    expect(markup).toContain(">Monitored domains</h1>");
    expect(markup).toContain('aria-label="Refresh monitored domains"');
    expect(markup).toContain(">Refresh</button>");
    expect(markup).toContain('data-v2-list="domains"');
    expect(markup).toContain('href="/domains/new"');
    expect(markup).not.toContain('data-v2-editor="domain-add"');
    expect(markup).toContain('data-v2-list="domains"');
  });

  it("renders the add form on demand without the domain list", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainManagement, { pathname: "/domains/new" }),
    );

    expect(markup).toContain(">Add a domain</h1>");
    expect(markup).toContain('data-v2-editor="domain-add"');
    expect(markup).not.toContain('data-v2-list="domains"');
    expect(markup).toContain('value="central"');
    expect(markup).toContain('value="per-zone"');
    expect(markup).toContain("Central routing");
    expect(markup).toContain("Per-domain routing");
  });

  it.each(["/domains/new", "/domains/new/"])(
    "prefills the single-domain form from one valid domain parameter on %s",
    (pathname) => {
      const renderAdd = (search) =>
        renderToStaticMarkup(createElement(DomainManagement, { pathname, search }));
      expect(renderAdd("?domain=MAIL.example.invalid%2E")).toContain(
        'value="mail.example.invalid"',
      );
      for (const search of [
        "",
        "?domain=not%20a%20domain.example.invalid",
        "?domain=mail.example.invalid&domain=other.example.invalid",
      ]) {
        expect(renderAdd(search)).toMatch(/<input[^>]*name="monitored-domain"[^>]*value=""/u);
      }
    },
  );

  it.each(["/domains/example.invalid", "/domains/example.invalid/"])(
    "keeps detail as a separate loading view on %s",
    (pathname) => {
      const markup = renderToStaticMarkup(
        createElement(DomainManagement, { pathname, search: "?domain=mail.example.invalid" }),
      );

      expect(markup).toContain("Loading domain…");
      expect(markup).not.toContain('data-v2-editor="domain-add"');
      expect(markup).not.toContain('data-v2-list="domains"');
    },
  );
});

describe("domain loading failure states", () => {
  it("keeps a failed inventory read distinct from an empty successful read", async () => {
    const unavailable = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            status: "error",
            error: { message: "The domain inventory is temporarily unavailable." },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
    );
    const error = "The domain inventory is temporarily unavailable.";
    await expect(loadDomainList(unavailable)).rejects.toThrow(error);

    const empty = await loadDomainList(
      vi.fn(
        async () =>
          new Response(JSON.stringify({ status: "ok", data: { domains: [] } }), {
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    expect(empty).toEqual([]);

    const markup = renderToStaticMarkup(
      createElement(DomainList, {
        domains: null,
        error,
        busy: false,
        onVerify: () => {},
        onRetry: () => {},
      }),
    );
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Monitored domains could not load");
    expect(markup).toContain("Try again");
    expect(markup).not.toContain("No monitored domains yet");
  });

  it("keeps a failed detail read out of the loading state and offers retry or back", async () => {
    const unavailable = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            status: "error",
            error: { message: "The domain detail is temporarily unavailable." },
          }),
          { status: 502, headers: { "content-type": "application/json" } },
        ),
    );
    const error = "The domain detail is temporarily unavailable.";
    await expect(loadDomainDetail("example.invalid", unavailable)).rejects.toThrow(error);

    const markup = renderToStaticMarkup(
      createElement(
        Fragment,
        null,
        createElement(DomainHeader, { domain: "example.invalid", health: null }),
        createElement(DomainDetailLoadState, { error, onRetry: () => {} }),
      ),
    );
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("The monitored domain could not load");
    expect(markup).toContain("Try again");
    expect(markup).toContain('href="/domains"');
    expect(markup).toContain("Back to domains");
    expect(markup).not.toContain("Loading domain…");
  });
});

describe("compact domain list", () => {
  it("leads with a health chip and expands verbose health bookkeeping", () => {
    const domain = {
      domain: "example.invalid",
      ingestMode: "central",
      isActive: true,
      health: {
        status: "incomplete",
        observedAt: "2026-08-20T00:00:00.000Z",
        isStale: false,
        staleAfterHours: 36,
        actionNeededCount: 2,
        uncheckedCount: 1,
      },
    };
    const markup = renderToStaticMarkup(
      createElement(DomainList, {
        domains: [domain],
        busy: false,
        onVerify: () => {},
      }),
    );

    expect(markup).toContain('data-domain-health-chip="action-needed"');
    expect(markup).toContain("Records need action");
    expect(markup).toContain("<details");
    expect(markup).toContain("Health details");
    expect(markup).toContain("2 records need action");
    expect(markup).toContain('href="/domains/example.invalid"');
  });

  it("renders a standalone health chip", () => {
    const markup = renderToStaticMarkup(createElement(DomainHealthChip, { health: null }));
    expect(markup).toContain('data-domain-health-chip="unchecked"');
    expect(markup).toContain("Not yet checked");
  });
});

describe("MTA-STS preview surface", () => {
  it("shows the generated body, DNS record, live MX records, and testing mode without publication", () => {
    const markup = renderToStaticMarkup(
      createElement(MtastsPreview, {
        state: {
          domain: "example.invalid",
          status: "ready",
          preview: {
            status: "preview",
            requiresPublicationConfirmation: true,
            domain: "example.invalid",
            mode: "testing",
            mx: ["mx1.example.invalid"],
            dnsRecord: "v=STSv1; id=abc123",
            body: "version: STSv1\r\nmode: testing\r\nmx: mx1.example.invalid\r\n",
          },
        },
      }),
    );

    expect(markup).toContain("MTA-STS policy preview");
    expect(markup).toContain("testing");
    expect(markup).toContain("mx1.example.invalid");
    expect(markup).toContain("v=STSv1; id=abc123");
    expect(markup).toContain("version: STSv1");
    expect(markup).toContain("Preview only");
    expect(markup).not.toContain('type="checkbox"');
    expect(markup).not.toMatch(/<button[^>]*>[^<]*publish/i);
  });

  it("fails closed when a ready preview response is malformed", () => {
    const markup = renderToStaticMarkup(
      createElement(MtastsPreview, {
        state: {
          domain: "example.invalid",
          status: "ready",
          preview: {
            mode: "testing",
            mx: null,
            dnsRecord: "v=STSv1; id=abc123",
            body: "version: STSv1\r\n",
          },
        },
      }),
    );

    expect(markup).toContain('role="alert"');
    expect(markup).toContain("preview response was invalid");
  });
});

describe("domain health consumer", () => {
  it("classifies every operator-visible health state without inferring it from copy", () => {
    const healthy = {
      status: "verified",
      isStale: false,
      actionNeededCount: 0,
      uncheckedCount: 0,
    };

    expect(domainHealthState(null)).toBe("unchecked");
    expect(domainHealthState(undefined)).toBe("unchecked");
    expect(domainHealthState(healthy)).toBe("healthy");
    expect(domainHealthState({ ...healthy, isStale: true })).toBe("stale");
    expect(domainHealthState({ ...healthy, status: "incomplete", actionNeededCount: 1 })).toBe(
      "action-needed",
    );
    expect(domainHealthState({ ...healthy, status: "unverifiable", uncheckedCount: 1 })).toBe(
      "could-not-check",
    );
  });

  it("offers list verification only when domain health needs attention", () => {
    expect(needsManualVerification(null)).toBe(true);
    expect(
      needsManualVerification({
        status: "verified",
        isStale: false,
        actionNeededCount: 0,
        uncheckedCount: 0,
      }),
    ).toBe(false);
    expect(
      needsManualVerification({
        status: "verified",
        isStale: true,
        actionNeededCount: 0,
        uncheckedCount: 0,
      }),
    ).toBe(true);
    expect(
      needsManualVerification({
        status: "verified",
        isStale: false,
        actionNeededCount: 1,
        uncheckedCount: 0,
      }),
    ).toBe(true);
    expect(
      needsManualVerification({
        status: "unverifiable",
        isStale: false,
        actionNeededCount: 0,
        uncheckedCount: 1,
      }),
    ).toBe(true);
  });

  it("renders status, staleness, and observation time accessibly", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainHealthIndicator, {
        health: {
          status: "incomplete",
          observedAt: "2026-08-18T12:00:00.000Z",
          isStale: true,
          staleAfterHours: 36,
          actionNeededCount: 2,
          uncheckedCount: 1,
        },
      }),
    );

    expect(markup).toContain("Action needed");
    expect(markup).toContain("Stale");
    expect(markup).toContain("2 records need action");
    expect(markup).toContain("1 record could not be checked");
    expect(markup).toContain("Stale after 36 hours");
    expect(markup).toContain('aria-label="Domain health: Check is stale"');
    expect(markup).toContain('data-domain-health-state="stale"');
    expect(markup).toContain('data-domain-health-field="state"');
    expect(markup).toContain('aria-label="Health state: Check is stale"');
    expect(markup).toContain('data-status="warn"');
    expect(markup).toContain('data-domain-health-field="verification"');
    expect(markup).toContain('aria-label="Verification state: Action needed"');
    expect(markup).toContain('data-domain-health-field="freshness"');
    expect(markup).toContain('aria-label="Check freshness: Stale"');
    expect(markup).toContain('data-domain-health-field="observation"');
    expect(markup).toMatch(/aria-label="Last DNS check: [^"]*2026/);
    expect(markup).toContain('data-domain-health-field="threshold"');
    expect(markup).toContain('aria-label="Staleness threshold: 36 hours"');
    expect(markup).toContain('data-domain-health-field="action-count"');
    expect(markup).toContain('aria-label="Records needing action: 2"');
    expect(markup).toContain('data-domain-health-field="unchecked-count"');
    expect(markup).toContain('aria-label="Records that could not be checked: 1"');
    expect(markup).toMatch(
      /<svg[^>]+aria-hidden="true"[^>]*>[\s\S]*?<\/svg>Check is stale<\/span>/u,
    );
  });

  it.each([null, undefined])(
    "keeps nullish health (%s) distinct from observed health",
    (health) => {
      const markup = renderToStaticMarkup(createElement(DomainHealthIndicator, { health }));

      expect(markup).toContain("Not yet checked");
      expect(markup).toContain('aria-label="Domain health: Not yet checked"');
      expect(markup).toContain('data-domain-health-state="unchecked"');
      expect(markup).toContain('aria-label="Health state: Not yet checked"');
      expect(markup).toContain('data-status="info"');
      expect(markup).toMatch(
        /<svg[^>]+aria-hidden="true"[^>]*>[\s\S]*?<\/svg>Not yet checked<\/span>/u,
      );
      expect(markup).not.toContain("Observed");
    },
  );

  it("renders the exact external authorisation state as accessible text", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainHealthIndicator, {
        health: {
          status: "incomplete",
          observedAt: "2026-08-20T00:00:00.000Z",
          isStale: false,
          staleAfterHours: 36,
          actionNeededCount: 1,
          uncheckedCount: 0,
          externalAuthorization: { required: true, status: "missing" },
        },
      }),
    );

    expect(markup).toContain("External authorisation: Missing");
    expect(markup).toContain('data-domain-health-field="external-authorization"');
    expect(markup).toContain('aria-label="External authorisation: Missing"');
  });

  it.each([undefined, null, 0, 12])(
    "claims volume only when observed: %s",
    (observedMessageCount) => {
      const markup = renderToStaticMarkup(
        createElement(ExternalAuthorizationNotice, {
          health: { externalAuthorization: { required: true, status: "missing" } },
          observedMessageCount,
        }),
      );
      expect(markup.includes("Report volume has been observed")).toBe(observedMessageCount === 12);
      expect(markup).not.toContain("Publish or correct");
    },
  );

  it.each(["published", "already-published", "denied", "unavailable"])(
    "shows provider outcome %s without claiming propagated DNS",
    (status) => {
      const markup = renderToStaticMarkup(
        createElement(ExternalAuthorizationNotice, {
          health: { externalAuthorization: { required: true, status: "missing" } },
          publication: { status },
        }),
      );
      if (status === "published" || status === "already-published") {
        expect(markup).toContain("Published by the platform");
        expect(markup).toContain("DNS propagation is not yet confirmed");
        expect(markup).not.toContain("authorisation is missing");
      } else {
        expect(markup).toContain(
          status === "denied" ? "Publication was denied" : "Publication is unavailable",
        );
        expect(markup).not.toContain("Published by the platform");
      }
    },
  );

  it("makes a missing authorisation actionable when observed volume is zero", () => {
    const markup = renderToStaticMarkup(
      createElement(ExternalAuthorizationNotice, {
        health: {
          externalAuthorization: { required: true, status: "missing" },
        },
        requiredRecords: [
          {
            kind: "external-authorization",
            name: "policy.example.invalid._report._dmarc.reports.example.invalid",
            value: "v=DMARC1;",
          },
        ],
        observedMessageCount: 0,
      }),
    );

    expect(markup).toContain("External report authorisation is missing");
    expect(markup).toContain("No report volume has been observed");
    expect(markup).toContain("zero volume alone does not prove a failure");
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("policy.example.invalid._report._dmarc.reports.example.invalid");
  });

  it("keeps a mismatched authorisation prominent even when reports are observed", () => {
    const markup = renderToStaticMarkup(
      createElement(ExternalAuthorizationNotice, {
        health: {
          externalAuthorization: { required: true, status: "mismatch" },
        },
        observedMessageCount: 12,
      }),
    );

    expect(markup).toContain("External report authorisation does not match");
    expect(markup).toContain("Report volume has been observed");
    expect(markup).toContain('role="alert"');
  });

  it("says that an unresolved authorisation could not be checked when volume is zero", () => {
    const markup = renderToStaticMarkup(
      createElement(ExternalAuthorizationNotice, {
        health: {
          externalAuthorization: { required: true, status: "unverifiable" },
        },
        observedMessageCount: 0,
      }),
    );

    expect(markup).toContain("could not be checked");
    expect(markup).toContain("No report volume has been observed");
    expect(markup).toContain("zero volume does not prove this record is missing");
    expect(markup).toContain('role="status"');
  });

  it("does not present an authorisation warning when the record is not required", () => {
    const markup = renderToStaticMarkup(
      createElement(ExternalAuthorizationNotice, {
        health: {
          externalAuthorization: { required: false, status: "not-required" },
        },
        observedMessageCount: 0,
      }),
    );

    expect(markup).toBe("");
  });
});

describe("domain records verification route", () => {
  it("keeps force verification available from Records even when health is current", () => {
    const detail = {
      domain: "customer.example.invalid",
      reportAddress: "reports@example.invalid",
      ingestMode: "central",
      isActive: true,
      intentionallyNonSending: null,
      health: {
        status: "verified",
        observedAt: "2026-08-22T00:00:00.000Z",
        isStale: false,
        staleAfterHours: 36,
        actionNeededCount: 0,
        uncheckedCount: 0,
      },
      requiredRecords: [],
      recommendation: null,
      removal: { summary: "Reports and assessments are retained." },
    };
    const markup = renderToStaticMarkup(
      createElement(DomainDetail, {
        detail,
        verification: null,
        busy: false,
        onVerify: () => {},
        onRemove: () => {},
        editDraft: { ...detail, preview: null, acknowledged: false },
        onEditChange: () => {},
        onPreviewChange: () => {},
        onApplyChange: () => {},
        mtastsPreview: null,
        onAcknowledge: () => {},
      }),
    );

    expect(markup).toContain("Verify DNS now");
    expect(markup).toContain('aria-label="Verify DNS now for customer.example.invalid"');
    expect(markup).toContain('id="domain-records-help"');
    expect(markup).toContain("A record that could not be checked is unknown, not missing.");
    const navigation = renderToStaticMarkup(
      createElement(DomainHeader, { domain: detail.domain, health: detail.health }),
    );
    expect(navigation).toContain('aria-label="Domain sections"');
    expect(navigation).toContain('aria-current="page"');
    let previousIndex = navigation.indexOf("Records");
    for (const section of DOMAIN_SECTIONS) {
      const index = navigation.indexOf(section.label);
      expect(index).toBeGreaterThan(previousIndex);
      expect(navigation).toContain(`href="/domains/customer.example.invalid/${section.path}"`);
      previousIndex = index;
    }
  });

  it("does not show consolidate guidance beside a published DMARC record", () => {
    const detail = {
      domain: "customer.example.invalid",
      reportAddress: "reports@example.invalid",
      ingestMode: "central",
      isActive: true,
      intentionallyNonSending: null,
      health: null,
      observedMessageCount: 1,
      requiredRecords: [
        {
          kind: "dmarc-policy",
          name: "_dmarc.customer.example.invalid",
          type: "TXT",
          value: "v=DMARC1; p=none",
          publishedBy: "customer",
          rationale: "Receive aggregate reports.",
        },
      ],
      recommendation: null,
      removal: { summary: "Reports and assessments are retained." },
    };
    const verification = {
      status: "verified",
      checkedAt: "2026-08-24T00:00:00.000Z",
      records: [
        {
          name: "_dmarc.customer.example.invalid",
          status: "published",
          suggestedValue: null,
          observed: ["v=DMARC1; p=none"],
        },
      ],
      missingRecords: [],
    };
    const markup = renderToStaticMarkup(
      createElement(DomainDetail, {
        detail,
        verification,
        busy: false,
        onVerify: () => {},
        onRemove: () => {},
        editDraft: { ...detail, preview: null, acknowledged: false },
        onEditChange: () => {},
        onPreviewChange: () => {},
        onApplyChange: () => {},
        mtastsPreview: null,
        onAcknowledge: () => {},
      }),
    );

    expect(markup).toContain("Published");
    expect(markup).not.toContain("Correct or consolidate");
  });
});

describe("domain mutation consumer contract", () => {
  const current = {
    ingestMode: "central",
    isActive: true,
    intentionallyNonSending: null,
  };
  const modeChange = {
    ingestMode: "per-zone",
    isActive: true,
    intentionallyNonSending: null,
  };

  it("uses only changed PATCH fields and previews before applying a mode change", () => {
    expect(buildDomainMutationBody(current, modeChange, { preview: true })).toEqual({
      ingestMode: "per-zone",
      preview: true,
    });
    expect(canApplyDomainChange(current, modeChange, null, false)).toBe(false);
    expect(canApplyDomainChange(current, modeChange, { consequence: "DNS" }, false)).toBe(false);
    expect(canApplyDomainChange(current, modeChange, { consequence: "DNS" }, true)).toBe(true);
    expect(
      buildDomainMutationBody(current, modeChange, {
        acknowledgeAddressChange: true,
      }),
    ).toEqual({
      ingestMode: "per-zone",
      acknowledgeAddressChange: true,
    });
  });

  it("sends an explicit non-sending intent without changing routing", () => {
    const requested = { ...current, intentionallyNonSending: true };

    expect(buildDomainMutationBody(current, requested)).toEqual({
      intentionallyNonSending: true,
    });
    expect(canApplyDomainChange(current, requested, null, false)).toBe(false);
    expect(canApplyDomainChange(current, requested, { consequence: "intent" }, false)).toBe(true);
  });

  it("renders the full preview consequence and DNS record changes", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainChangePreviewPanel, {
        preview: {
          currentIngestMode: "central",
          requestedIngestMode: "per-zone",
          currentIsActive: true,
          requestedIsActive: true,
          currentReportAddress: "reports.example.invalid",
          resultingReportAddress: "example.invalid",
          effect: "report-address-changed",
          reportTokenPreserved: true,
          requiredRecordChanges: [
            {
              action: "update",
              record: {
                kind: "dmarc-policy",
                name: "_dmarc.example.invalid",
                type: "TXT",
                value: "v=DMARC1; rua=mailto:example.invalid",
                publishedBy: "customer",
                rationale: "Keep aggregate reporting pointed at this domain.",
              },
              previousValue: "v=DMARC1; rua=mailto:old.example.invalid",
            },
          ],
          consequence: "Receivers will use the new address after the DNS changes propagate.",
        },
        modeChanged: true,
        acknowledged: false,
        busy: false,
        canApply: false,
        onAcknowledge: () => {},
        onApply: () => {},
        confirmationOpen: true,
        onOpenConfirmation: () => {},
        onCancelConfirmation: () => {},
      }),
    );

    expect(markup).toContain("Receivers will use the new address");
    expect(markup).toContain("reports.example.invalid");
    expect(markup).toContain("example.invalid");
    expect(markup).toContain("Preserved");
    expect(markup).toContain("update");
    expect(markup).toContain("v=DMARC1; rua=mailto:old.example.invalid");
    expect(markup).toContain("requires the DNS changes shown above");
    expect(markup).toContain('role="alertdialog"');
    expect(markup).toContain('aria-describedby="domain-change-consequence"');
    expect(markup).toContain('tabindex="-1"');
    expect(markup).toContain("Confirm address change");
  });
});

describe("domain recommendation consumer", () => {
  it("translates presentation-only recommendation wording without hiding DNS evidence", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainRecommendation, {
        intentionallyNonSending: null,
        recommendation: {
          complete: false,
          group: {
            title: "Sending posture evidence unavailable",
            reason:
              "The engine cannot select a sending-domain record set or no-mail hardening set until the domain posture is known.",
            records: [
              {
                id: "dmarc",
                name: "_dmarc.example.invalid",
                type: "TXT",
                reason:
                  "Assessment-backed DMARC policy evidence is not available on this domain detail read.",
                risk: { level: "high", detail: "Review before publishing." },
              },
            ],
          },
        },
      }),
    );
    expect(markup).toContain("TXT _dmarc.example.invalid");
    expect(markup).not.toMatch(
      /not available on this domain detail read|the engine cannot select/iu,
    );
    expect(markup).toContain("No DMARC assessment evidence is available for this domain.");
    expect(markup).toContain(
      "Confirm whether this domain sends mail before choosing which DNS records to publish.",
    );
  });

  it("describes the saved MTA-STS policy without obscuring its public exposure", () => {
    const markup = renderToStaticMarkup(
      createElement(MtastsInitialPreparation, {
        applicability: "applicable",
        state: {
          status: "ready",
          initial: {
            domain: "example.invalid",
            state: "prepared",
            discovery: "pending",
            policy: {
              id: "example1",
              mode: "testing",
              mx: ["mx.example.invalid"],
              maxAge: 86400,
              body: "version: STSv1",
              createdAt: "2026-12-01T12:00:00.000Z",
              publishedAt: null,
              revision: 1,
            },
          },
        },
      }),
    );
    expect(markup).toContain("version: STSv1");
    expect(markup).not.toContain("returned by the preparation service");
    expect(markup).toContain("Its contents may already be public");
  });

  it("does not expose copy actions while recommendation evidence is incomplete", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainRecommendation, {
        recommendation: {
          complete: false,
          group: {
            title: "Policy recommendation evidence unavailable",
            reason: "Intent cannot be determined.",
            records: [
              {
                id: "spf",
                name: "example.invalid",
                type: "TXT",
                reason: "Sending evidence is unavailable.",
                recommendedValue: "v=spf1 -all",
                risk: {
                  level: "critical",
                  detail: "Review before publishing.",
                },
              },
            ],
          },
        },
      }),
    );

    expect(markup).toContain("Recommendation evidence is incomplete");
    expect(markup).toContain("v=spf1 -all");
    expect(markup).not.toContain("<button");
  });

  it.each([
    ["retention-expired", "Retention expired for this window"],
    ["never-received", "No reports received for this window"],
  ])("renders exact unavailable-evidence copy for %s", (evidenceAvailability, copy) => {
    const markup = renderToStaticMarkup(
      createElement(DomainRecommendation, {
        recommendation: {
          complete: false,
          evidenceAvailability,
          group: { title: "Evidence unavailable", reason: "Review evidence.", records: [] },
        },
      }),
    );

    expect(markup).toContain(copy);
  });

  it("renders duplicated recommendation prose only once", () => {
    const duplicate = "Review this policy before publishing.";
    const markup = renderToStaticMarkup(
      createElement(DomainRecommendation, {
        recommendation: {
          complete: false,
          evidenceAvailability: "available",
          group: {
            title: "Review policy",
            reason: duplicate,
            records: [
              {
                id: "dmarc",
                name: "_dmarc.example.invalid",
                type: "TXT",
                reason: `  ${duplicate}  `,
                recommendedValue: null,
                risk: { level: "warning", detail: duplicate },
              },
            ],
          },
        },
      }),
    );

    expect(markup.split(duplicate)).toHaveLength(2);
  });
});

describe("DNS record copy safety", () => {
  it("requires an explicit merged value before making a DMARC value copyable", () => {
    const record = {
      kind: "dmarc-policy",
      name: "_dmarc.example.invalid",
      value: "v=DMARC1; p=none",
    };

    expect(
      copyValueForRecord(record, {
        status: "missing",
        suggestedValue: null,
      }),
    ).toBe("v=DMARC1; p=none");
    expect(
      copyValueForRecord(record, {
        status: "mismatch",
        suggestedValue: null,
      }),
    ).toBeNull();
    expect(
      copyValueForRecord(record, {
        suggestedValue: "v=DMARC1; p=quarantine; rua=mailto:reports@example.invalid",
      }),
    ).toBe("v=DMARC1; p=quarantine; rua=mailto:reports@example.invalid");
  });

  it("makes host names copyable in the manual records table", () => {
    const detail = {
      domain: "customer.example.invalid",
      reportAddress: "reports@example.invalid",
      ingestMode: "central",
      isActive: true,
      intentionallyNonSending: null,
      health: null,
      requiredRecords: [
        {
          kind: "dmarc-policy",
          name: "_dmarc.customer.example.invalid",
          type: "TXT",
          value: "v=DMARC1; p=none; rua=mailto:reports@example.invalid",
          publishedBy: "customer",
          rationale: "Receive aggregate reports.",
        },
      ],
      recommendation: null,
      removal: { summary: "Reports and assessments are retained." },
    };

    const markup = renderToStaticMarkup(
      createElement(DomainDetail, {
        detail,
        verification: null,
        busy: false,
        onVerify: () => {},
        onRemove: () => {},
        editDraft: { ...detail, preview: null, acknowledged: false },
        onEditChange: () => {},
        onPreviewChange: () => {},
        onApplyChange: () => {},
        mtastsPreview: null,
        onAcknowledge: () => {},
      }),
    );

    expect(markup).toContain(
      'aria-label="Copy value for _dmarc.customer.example.invalid (host name)"',
    );
  });
});

describe("provider DNS publication UI contract", () => {
  const baseDetail = {
    domain: "customer.example.invalid",
    reportAddress: "reports@example.invalid",
    ingestMode: "central",
    isActive: true,
    intentionallyNonSending: null,
    health: null,
    requiredRecords: [
      {
        kind: "dmarc-policy",
        name: "_dmarc.customer.example.invalid",
        type: "TXT",
        value: "v=DMARC1; p=none; rua=mailto:reports@example.invalid",
        publishedBy: "customer",
        rationale: "Receive aggregate reports.",
      },
    ],
    recommendation: null,
    removal: { summary: "Reports and assessments are retained." },
  };

  function renderDetail(overrides = {}) {
    const detail = { ...baseDetail, ...(overrides.detail ?? {}) };
    return renderToStaticMarkup(
      createElement(DomainDetail, {
        detail,
        verification: overrides.verification ?? null,
        busy: false,
        onVerify: () => {},
        onRemove: () => {},
        editDraft: { ...detail, preview: null, acknowledged: false },
        onEditChange: () => {},
        onPreviewChange: () => {},
        onApplyChange: () => {},
        mtastsPreview: null,
        onAcknowledge: () => {},
        ...overrides.props,
      }),
    );
  }

  it("omits provider publication when no provider is configured", () => {
    const markup = renderDetail({ detail: { providerDnsConfigured: false } });
    expect(markup).not.toContain("Publish via DNS provider");
    expect(markup).toContain("Required DNS records");
  });

  it("offers provider publication when configured and renders all clear outcomes with manual fallback", () => {
    const configured = renderDetail({ detail: { providerDnsConfigured: true } });
    expect(configured).toContain("Publish via DNS provider");
    expect(configured).toContain("Credentials stay on the server");

    const record = baseDetail.requiredRecords[0];
    const zone = { id: "zone-1", name: "example.invalid" };

    const confirmed = renderDetail({
      detail: { providerDnsConfigured: true },
      verification: {
        status: "incomplete",
        checkedAt: "2026-08-24T00:00:00.000Z",
        records: [{ name: record.name, status: "missing", suggestedValue: null, observed: [] }],
        missingRecords: [record],
      },
      props: {
        providerPublication: {
          domain: baseDetail.domain,
          status: "confirmed",
          publication: { status: "confirmed", zone, records: [record], published: [record] },
        },
      },
    });
    expect(confirmed).toContain('data-provider-dns-outcome="confirmed"');
    expect(confirmed).toContain("example.invalid");
    // Independent DNS verification still decides the verification state and table status.
    expect(confirmed).toContain('data-domain-verification="incomplete"');
    expect(confirmed).toContain("Missing");

    const unconfirmed = renderDetail({
      detail: { providerDnsConfigured: true },
      props: {
        providerPublication: {
          domain: baseDetail.domain,
          status: "unconfirmed",
          publication: {
            status: "unconfirmed",
            zone,
            records: [record],
            published: [record],
            pending: [record],
          },
        },
      },
    });
    expect(unconfirmed).toContain('data-provider-dns-outcome="unconfirmed"');
    expect(unconfirmed).toContain("Required DNS records");

    const outOfScope = renderDetail({
      detail: { providerDnsConfigured: true },
      props: {
        providerPublication: {
          domain: baseDetail.domain,
          status: "zone-not-in-scope",
          publication: {
            status: "zone-not-in-scope",
            domain: baseDetail.domain,
            records: [record],
          },
        },
      },
    });
    expect(outOfScope).toContain('data-provider-dns-outcome="out-of-scope"');
    expect(outOfScope).toContain("Required DNS records");

    const fallback = renderDetail({
      detail: { providerDnsConfigured: true },
      props: {
        providerPublication: {
          domain: baseDetail.domain,
          status: "raw-records",
          publication: {
            status: "raw-records",
            records: [record],
            reason: "provider-unavailable",
          },
        },
      },
    });
    expect(fallback).toContain('data-provider-dns-outcome="manual-fallback"');
    expect(fallback).toContain("Required DNS records");

    const errored = renderDetail({
      detail: { providerDnsConfigured: true },
      props: {
        providerPublication: {
          domain: baseDetail.domain,
          status: "error",
          error: "The DNS provider rejected the request.",
        },
      },
    });
    expect(errored).toContain('data-provider-dns-outcome="error"');
    expect(errored).toContain('role="alert"');
    expect(errored).toContain("The DNS provider rejected the request.");
    expect(errored).toContain("Required DNS records");
  });
});

describe("multi-domain batch parsing and outcome summary", () => {
  it("splits comma and newline lists, strips web URLs, and deduplicates normalized domains", () => {
    const parsed = parseBatchDomains(
      "https://One.Example.Invalid/login, two.example.invalid\n\none.example.invalid.\n",
      3,
    );

    expect(parsed.error).toBe("");
    expect(parsed.entries).toEqual([
      {
        raw: "https://One.Example.Invalid/login",
        domain: "One.Example.Invalid",
        normalized: "one.example.invalid",
      },
      {
        raw: "two.example.invalid",
        domain: "two.example.invalid",
        normalized: "two.example.invalid",
      },
    ]);
  });

  it("rejects empty and over-limit domain lists", () => {
    expect(parseBatchDomains(" , \n ", 2).error).toBe("Enter at least one domain to add.");
    expect(
      parseBatchDomains("a.example.invalid, b.example.invalid, c.example.invalid", 2).error,
    ).toBe("Enter at most 2 domains at a time.");
  });

  it("links to records and the setup journey only for added outcomes", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainAddOutcomes, {
        outcomes: [
          {
            domain: "added.example.invalid",
            ingestMode: "central",
            status: "added",
            detail: "Central routing. Ready to review DNS records.",
          },
          {
            domain: "taken.example.invalid",
            ingestMode: "central",
            status: "failed",
            detail: "That domain is already monitored.",
          },
        ],
      }),
    );

    expect(markup).toContain("1 added, 1 not added");
    expect(markup).toContain('href="/domains/added.example.invalid"');
    expect(markup).toContain('aria-label="Open records for added.example.invalid"');
    expect(markup).toContain('href="/domains/added.example.invalid/journey"');
    expect(markup).toContain('aria-label="Open setup journey for added.example.invalid"');
    expect(markup).toContain("That domain is already monitored.");
    expect(markup).not.toContain('href="/domains/taken.example.invalid"');
    expect(markup).not.toContain('href="/domains/taken.example.invalid/journey"');
  });
});
