import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DomainJourneyPage, {
  SetupJourney,
  setupJourneyPath,
  setupJourneyState,
} from "../../src/client/domain-journey.jsx";

const centralJourney = {
  policyDomain: "mail.example.invalid",
  ingestMode: "central",
  steps: [
    {
      id: "monitoring",
      title: "Monitor the domain",
      state: "complete",
      detail: "Monitoring and ingest attribution are active.",
      action: null,
    },
    {
      id: "report-routing",
      title: "Publish and verify report routing",
      state: "action-needed",
      detail: "One of two central reporting records still needs action.",
      action: {
        label: "Review and verify records",
        href: "/domains/mail.example.invalid",
      },
    },
    {
      id: "first-report",
      title: "Receive the first report",
      state: "waiting",
      detail: "No report receipt is stored yet.",
      action: {
        label: "Review central reporting address",
        href: "/domains/mail.example.invalid",
      },
    },
    {
      id: "source-classification",
      title: "Decide on sending sources",
      state: "waiting",
      detail: "Source evidence appears after aggregate report rows arrive.",
      action: { label: "Review sending sources", href: "/sources" },
    },
    {
      id: "enforcement-readiness",
      title: "Reach enforcement readiness",
      state: "action-needed",
      detail: "Two stored rollout blockers remain.",
      action: { label: "Resolve rollout blockers", href: "/rollout" },
    },
  ],
};

describe("domain setup journey", () => {
  it("uses one exact per-domain API path and requires an action for every incomplete step", () => {
    expect(setupJourneyPath("mail.example.invalid")).toBe(
      "/api/v1/setup-journey?policyDomain=mail.example.invalid",
    );
    expect(setupJourneyState(centralJourney)).toEqual(centralJourney);
    expect(
      setupJourneyState({
        ...centralJourney,
        steps: centralJourney.steps.map((step) =>
          step.id === "first-report" ? { ...step, action: null } : step,
        ),
      }),
    ).toBeNull();
  });

  it("renders the server order and concrete actions without replacing real state with a score", () => {
    const markup = renderToStaticMarkup(
      createElement(SetupJourney, {
        data: setupJourneyState(centralJourney),
        domain: "mail.example.invalid",
      }),
    );

    expect(markup).toContain('data-ingest-mode="central"');
    expect(markup).toContain("Central reporting address");
    expect(markup).toContain('data-journey-step="monitoring"');
    expect(markup.indexOf('data-journey-step="monitoring"')).toBeLessThan(
      markup.indexOf('data-journey-step="report-routing"'),
    );
    expect(markup.indexOf('data-journey-step="report-routing"')).toBeLessThan(
      markup.indexOf('data-journey-step="first-report"'),
    );
    expect(markup).toContain('href="/domains/mail.example.invalid"');
    expect(markup).toContain('href="/sources"');
    expect(markup).toContain('href="/rollout"');
    expect(markup).not.toContain("score");
    expect(markup).not.toContain("Not yet available");
    expect(markup).toContain('data-status="ok"');
    expect(markup).toContain('data-status="warn"');
    expect(markup).toContain('data-status="info"');
    expect(
      renderToStaticMarkup(createElement(DomainJourneyPage, { domain: "mail.example.invalid" })),
    ).toContain('data-v2-detail="domain-journey"');
  });

  it("labels per-zone mode as direct inbound mail and preserves its waiting evidence state", () => {
    const direct = {
      ...centralJourney,
      ingestMode: "per-zone",
      steps: centralJourney.steps.map((step) =>
        step.id === "report-routing"
          ? {
              ...step,
              state: "waiting",
              detail:
                "The DMARC record is verified, but direct inbound mail remains unproven until a report arrives.",
            }
          : step,
      ),
    };
    const markup = renderToStaticMarkup(
      createElement(SetupJourney, {
        data: setupJourneyState(direct),
        domain: "mail.example.invalid",
      }),
    );

    expect(markup).toContain('data-ingest-mode="per-zone"');
    expect(markup).toContain("Direct inbound mail");
    expect(markup).toContain("remains unproven until a report arrives");
    expect(markup).toContain('data-step-state="waiting"');
  });

  it("renders an invalid response as recoverable failure instead of an empty journey", () => {
    const markup = renderToStaticMarkup(
      createElement(SetupJourney, {
        data: null,
        domain: "mail.example.invalid",
        onRetry: () => undefined,
      }),
    );

    expect(markup).toContain("Setup journey could not be read");
    expect(markup).toContain('aria-label="Try again to load the setup journey"');
    expect(markup).not.toContain("No setup journey");
  });
});
