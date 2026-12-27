import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { AlertsDashboard } from "../../src/client/alerts.jsx";
import AppShell, { hasCapabilitiesHint, loadInstanceStatus } from "../../src/client/app-shell.jsx";
import DomainHostedSpfPage from "../../src/client/domain-hosted-spf.jsx";
import DomainManagedRecordsPage from "../../src/client/domain-managed-records.jsx";
import {
  ExternalAuthorizationNotice,
  MtastsInitialPreparation,
} from "../../src/client/domain-management/detail.jsx";
import { DomainHeader } from "../../src/client/domain-management/header.jsx";
import {
  InstanceCapabilitiesContext,
  SELFHOST_CAPABILITIES,
} from "../../src/client/instance-capabilities.jsx";
import PendingChangesPage from "../../src/client/pending-changes.jsx";
import RelayPage from "../../src/client/relay.jsx";

function withCapabilities(capabilities, element) {
  return createElement(InstanceCapabilitiesContext.Provider, { value: capabilities }, element);
}

describe("dashboard runtime capabilities for the Docker Compose flavour", () => {
  it("parses restricted capabilities from /api/v1/instance and rejects malformed payloads", async () => {
    const request = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            apiVersion: "v1",
            status: "ok",
            data: { demoMode: false, capabilities: SELFHOST_CAPABILITIES },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    await expect(loadInstanceStatus(request)).resolves.toEqual({
      demoMode: false,
      capabilities: SELFHOST_CAPABILITIES,
    });

    const badRequest = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            apiVersion: "v1",
            status: "ok",
            data: { demoMode: false, capabilities: { unknown_feature: "unavailable" } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    await expect(loadInstanceStatus(badRequest)).rejects.toThrow("invalid");
  });

  it("detects only the exact server-rendered capabilities hint", () => {
    const restricted = {
      querySelector: vi.fn(() => ({ getAttribute: vi.fn(() => "restricted") })),
    };
    const other = {
      querySelector: vi.fn(() => ({ getAttribute: vi.fn(() => "full") })),
    };
    expect(hasCapabilitiesHint(restricted)).toBe(true);
    expect(hasCapabilitiesHint(other)).toBe(false);
    expect(hasCapabilitiesHint(undefined)).toBe(false);
  });

  it("hides Relay and Pending changes from navigation when those capabilities are unavailable", () => {
    const restricted = renderToStaticMarkup(
      createElement(AppShell, { capabilities: SELFHOST_CAPABILITIES }),
    );
    const standard = renderToStaticMarkup(createElement(AppShell, { capabilities: null }));

    expect(restricted).not.toContain('href="/relay"');
    expect(restricted).not.toContain('href="/pending-changes"');
    expect(restricted).toContain('href="/domains"');
    expect(restricted).toContain('href="/alerts"');

    expect(standard).toContain('href="/relay"');
    expect(standard).toContain('href="/pending-changes"');
  });

  it("renders plain unavailable notices instead of forms on Pending changes, Relay, and Hosted SPF", () => {
    const pendingHtml = renderToStaticMarkup(
      withCapabilities(SELFHOST_CAPABILITIES, createElement(PendingChangesPage)),
    );
    expect(pendingHtml).toContain('data-capability-unavailable="pending_changes"');
    expect(pendingHtml).toContain("Pending changes are unavailable in this deployment flavour");
    expect(pendingHtml).not.toContain("Approve and apply");

    const relayHtml = renderToStaticMarkup(
      withCapabilities(SELFHOST_CAPABILITIES, createElement(RelayPage)),
    );
    expect(relayHtml).toContain('data-capability-unavailable="relay"');
    expect(relayHtml).toContain("Secure relay is unavailable in this deployment flavour");
    expect(relayHtml).not.toContain("Issue credential");

    const hostedSpfHtml = renderToStaticMarkup(
      withCapabilities(
        SELFHOST_CAPABILITIES,
        createElement(DomainHostedSpfPage, { domain: "example.com" }),
      ),
    );
    expect(hostedSpfHtml).toContain('data-hosted-spf-status="unbound"');
    expect(hostedSpfHtml).toContain("automated DNS publication");
    expect(hostedSpfHtml).not.toContain("Preview automatic hosted target");
  });

  it("omits the Hosted SPF tab from DomainHeader and marks managed records read-only when DNS publication is unavailable", () => {
    const restrictedHeader = renderToStaticMarkup(
      withCapabilities(
        SELFHOST_CAPABILITIES,
        createElement(DomainHeader, { domain: "example.com", section: "" }),
      ),
    );
    const standardHeader = renderToStaticMarkup(
      withCapabilities(null, createElement(DomainHeader, { domain: "example.com", section: "" })),
    );

    expect(restrictedHeader).not.toContain("/domains/example.com/hosted-spf");
    expect(restrictedHeader).toContain("/domains/example.com/tls-policy");
    expect(standardHeader).toContain("/domains/example.com/hosted-spf");

    const managedRecords = renderToStaticMarkup(
      withCapabilities(
        SELFHOST_CAPABILITIES,
        createElement(DomainManagedRecordsPage, { domain: "example.com" }),
      ),
    );
    expect(managedRecords).toContain('data-capability-unavailable="dns_publication"');
    expect(managedRecords).toContain("Automated DNS restoration is unavailable");
  });

  it("does not offer email delivery channels on Alerts when alert_email is unavailable", () => {
    const props = {
      rules: [],
      channels: [],
      events: [],
      digests: [],
      activeTab: "channels",
      onSaveRule: () => {},
      onAddChannel: () => {},
      onTestChannel: () => {},
      onRemoveChannel: () => {},
    };
    const restricted = renderToStaticMarkup(
      withCapabilities(SELFHOST_CAPABILITIES, createElement(AlertsDashboard, props)),
    );
    const standard = renderToStaticMarkup(
      withCapabilities(null, createElement(AlertsDashboard, props)),
    );

    expect(restricted).not.toContain('value="email"');
    expect(restricted).toContain('<option value="webhook"');
    expect(restricted).toContain("Email alert delivery");
    expect(standard).toContain('<option value="email"');
  });

  it("updates external authorisation and MTA-STS copy for manual DNS when dns_publication is unavailable", () => {
    const authNotice = renderToStaticMarkup(
      withCapabilities(
        SELFHOST_CAPABILITIES,
        createElement(ExternalAuthorizationNotice, {
          health: { externalAuthorization: { status: "missing" } },
          requiredRecords: [
            {
              kind: "external-authorization",
              name: "example.com._report._dmarc.reports.example.net",
              value: "v=DMARC1;",
            },
          ],
          observedMessageCount: 0,
          publication: { status: "unavailable" },
        }),
      ),
    );
    expect(authNotice).toContain("Automated DNS publication is unavailable");
    expect(authNotice).toContain("Publish this external authorisation TXT record manually");
    expect(authNotice).not.toContain("do not publish it yourself");

    const mtasts = renderToStaticMarkup(
      withCapabilities(
        SELFHOST_CAPABILITIES,
        createElement(MtastsInitialPreparation, {
          state: { status: "ready", initial: { state: "absent", domain: "example.com" } },
          applicability: "applicable",
          busy: false,
        }),
      ),
    );
    expect(mtasts).toContain('data-capability-note="mta-sts-manual-dns"');
    expect(mtasts).toContain("/.well-known/mta-sts.txt");
    expect(mtasts).toContain("Prepare testing policy");
  });
});
