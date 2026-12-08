import { describe, expect, it } from "vitest";
import dmarcPolicy from "../../src/assessment/checks/dmarc/record";
import { createAssessmentOrchestrator } from "../../src/assessment/orchestrator";
import { createCheckRegistry } from "../../src/assessment/registry";
import { scoreFindings } from "../../src/assessment/scoring";
import { requiredRecordsFor } from "../../src/domains/records";
import { captureDomainDnsSnapshot } from "../../src/domains/snapshot";
import { domainHealthFromSnapshot, verificationFromSnapshot } from "../../src/domains/verification";
import { projectOverview } from "../../src/features/overview/projection";
import { createResolver, type Resolver } from "../../src/shared/resolver";
import { withWireTxt } from "../fixtures/dns/txt";

const DOMAIN = "policy.example.invalid";
const NAME = `_dmarc.${DOMAIN}`;
const VALID = `v=DMARC1; p=reject; rua=mailto:dmarc@${DOMAIN}`;
const MALFORMED = `"${VALID}",mailto:other@${DOMAIN};`;
const NOW = new Date("2026-08-19T12:00:00.000Z");

function resolverFor(transport: "json" | "wire", value: string): Resolver {
  const resolver = createResolver({
    primaryEndpoint: "https://resolver.example.invalid/dns-query",
    secondaryEndpoint: "https://secondary.example.invalid/dns-query",
    retries: 0,
    fetch(input) {
      const name = new URL(String(input)).searchParams.get("name");
      return Promise.resolve(
        Response.json({
          Status: 0,
          Answer: name === NAME ? [{ type: 16, name: `${NAME}.`, TTL: 60, data: value }] : [],
        }),
      );
    },
  });
  return transport === "wire"
    ? withWireTxt(resolver, NAME, [value.slice(0, 7), value.slice(7)])
    : resolver;
}

describe.each(["json", "wire"] as const)("%s DoH TXT policy verdicts", (transport) => {
  it.each([MALFORMED, `"${VALID}"`])(
    "keeps literal quotes visible as an actionable invalid record: %s",
    async (value) => {
      const snapshot = await captureDomainDnsSnapshot({
        tenantId: "tenant-a",
        domain: DOMAIN,
        reportingDomain: DOMAIN,
        trigger: "on-demand",
        observedAt: NOW.toISOString(),
        resolver: resolverFor(transport, value),
      });
      const required = requiredRecordsFor(DOMAIN, "per-zone", "a".repeat(48), DOMAIN);
      const verification = verificationFromSnapshot(required, snapshot);
      expect(verification?.records[0]).toMatchObject({
        status: "mismatch",
        observed: [value],
        detail: expect.stringContaining("start with v=DMARC1"),
        suggestedValue: null,
      });
      const health = domainHealthFromSnapshot(required, snapshot, NOW);
      expect(health).toMatchObject({
        status: "incomplete",
        actionNeededCount: 1,
        uncheckedCount: 0,
      });
      expect(
        projectOverview({
          domains: [{ domain: DOMAIN, isActive: true, health }],
          rollups: [],
          alerts: [],
          assessments: [],
        }).attention,
      ).toMatchObject([
        { policyDomain: DOMAIN, state: "action-needed", actionNeededCount: 1, uncheckedCount: 0 },
      ]);
    },
  );

  it.each([
    [MALFORMED, "fail", 0],
    [`"${VALID}"`, "fail", 0],
    [VALID, "pass", 100],
  ] as const)("completes and scores %s as %s", async (value, status, score) => {
    const registry = createCheckRegistry({ "dmarc/record": { default: dmarcPolicy } });
    const run = await createAssessmentOrchestrator(registry).runScheduled({
      domain: DOMAIN,
      resolver: resolverFor(transport, value),
    });
    expect(run.findings).toMatchObject([{ checkId: "dmarc-policy", status }]);
    expect(run).toMatchObject({ completeness: "complete", errorCheckIds: [], skippedCheckIds: [] });
    expect(
      scoreFindings(
        run.findings.map((finding) => ({ finding, severity: dmarcPolicy.check.severity })),
      ),
    ).toMatchObject({
      score,
      components: [{ checkId: "dmarc-policy", status, included: true }],
    });
  });
});
