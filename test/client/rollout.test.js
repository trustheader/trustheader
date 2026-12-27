import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  loadRollout,
  RolloutGuidance,
  RolloutView,
  sourceRemediationHref,
} from "../../src/client/rollout.jsx";

const assessment = {
  policyDomain: "example.invalid",
  observationWindow: {
    observedSince: "2026-08-01T00:00:00.000Z",
    observedUntil: "2026-08-20T00:00:00.000Z",
    observedDays: 19,
    minimumDays: 30,
    adequate: false,
    detail:
      "19 days are available; the 30-day minimum has not been met, so readiness cannot be established.",
  },
  currentStage: {
    kind: "monitoring",
    label: "Monitoring",
    policy: "none",
    effectivePolicy: "none",
    mechanism: "none",
    pct: null,
    testing: null,
    observedAt: "2026-08-20T00:00:00.000Z",
    enteredAt: "2026-08-01T00:00:00.000Z",
    daysInStage: 19,
    isStalled: false,
  },
  nextStep: {
    kind: "advance-policy",
    fromPolicy: "none",
    targetPolicy: "quarantine",
    targetTesting: "n",
    recordName: "_dmarc.example.invalid",
    recordValue: "v=DMARC1; p=quarantine; t=n",
    reason: "Move from monitoring to quarantine after the evidence is adequate.",
    prerequisites: ["Observe at least 30 days of report evidence."],
  },
  nextAction: {
    kind: "publish-dns-record",
    mode: "dns",
    recordName: "_dmarc.example.invalid",
    recordType: "TXT",
    recordValue: "v=DMARC1; p=quarantine; t=n",
    targetPolicy: "quarantine",
    blocked: true,
    blockedBy: ["observation-window"],
  },
  recommendation: "hold",
  recommendationDetail: "Hold at monitoring until the observation window is complete.",
  readiness: {
    state: "cannot-evaluate",
    suitableForEnforcement: false,
    conservative: true,
    hasObservedSources: true,
    blockingSourceCount: 0,
    basis: "Sender inventory is incomplete.",
    blockers: [],
  },
  blockers: [
    {
      id: "observation-window",
      kind: "observation-window",
      severity: "warn",
      sourceIp: null,
      sender: null,
      messageCount: null,
      sourceEntityKey: null,
      sourceEntityName: null,
      detail: "The minimum observation window has not been met.",
      remediation: "Keep monitoring until 30 days of evidence are available.",
      remediationHref: "/reports",
    },
  ],
  senderRemediations: [
    {
      rank: 1,
      blocking: true,
      sourceIp: "192.0.2.11",
      sender: "sender.example.invalid",
      messageCount: 700,
      blockerKinds: ["unauthenticated-sender"],
      decision: "authorized",
      progress: "in-progress",
      availability: "exact",
      platform: {
        platformKey: "fictional-mail",
        platformName: "Fictional Mail",
        guidanceUrl: "https://docs.example.invalid/authentication",
      },
      exactRecords: [
        {
          kind: "spf-include",
          recordName: "@",
          recordType: "TXT",
          value: "include:_spf.example.invalid",
          instruction:
            "Add include:_spf.example.invalid to the existing SPF record; do not replace other authorised mechanisms.",
          provenance: "versioned-platform-spf",
          observedAt: "2026-08-20T00:00:00.000Z",
        },
      ],
      detail: "Exact remediation is available from stored evidence.",
    },
  ],
  impacts: [
    {
      targetPolicy: "quarantine",
      evidenceState: "unavailable",
      observedMessages: 0,
      evaluatedMessages: 0,
      failedMessages: 0,
      unknownMessages: 0,
      affectedMessages: null,
      affectedSenders: [],
      detail: "No real aggregate-report rows were available; impact is unavailable, not zero.",
    },
    {
      targetPolicy: "reject",
      evidenceState: "unavailable",
      observedMessages: 0,
      evaluatedMessages: 0,
      failedMessages: 0,
      unknownMessages: 0,
      affectedMessages: null,
      affectedSenders: [],
      detail: "No real aggregate-report rows were available; impact is unavailable, not zero.",
    },
  ],
  warnings: [],
};

function renderDetail(selected) {
  return renderToStaticMarkup(
    createElement(RolloutView, { assessments: [selected], selectedDomain: selected.policyDomain }),
  );
}

describe("rollout client surface", () => {
  it("labels an undecided nonblocking sender honestly and neutrally", () => {
    const markup = renderDetail({
      ...assessment,
      impacts: [],
      senderRemediations: [
        {
          ...assessment.senderRemediations[0],
          rank: null,
          blocking: false,
          blockerKinds: [],
          decision: "uncategorized",
          progress: "needs-review",
          availability: "unavailable",
          exactRecords: [],
        },
      ],
    });
    expect(markup).toContain("Decision needed");
    expect(markup).not.toContain("Decision recorded");
    expect(markup).not.toContain("Needs review");
    expect(markup).toContain("No stricter policy step remains");
  });

  it("accepts an enforcing assessment without modelled stricter steps", async () => {
    const request = async () => ({
      ok: true,
      json: async () => ({
        status: "ok",
        data: { assessments: [{ ...assessment, impacts: [] }] },
      }),
    });
    await expect(loadRollout(request)).resolves.toHaveLength(1);
  });
  it("explains policy impact and what reviewing a source decision changes", () => {
    const markup = renderToStaticMarkup(createElement(RolloutGuidance));

    expect(markup).toContain("How to use rollout guidance");
    expect(markup).toContain("moving a domain from monitoring towards quarantine or rejection");
    expect(markup).toContain("does not publish or change the domain policy");
    expect(markup).toContain("changes how that sender is counted in future");
    expect(markup).toContain('aria-controls="rollout-guidance-content"');
  });

  it("loads only the frozen rollout assessment envelope", async () => {
    const request = async (path) => ({
      ok: true,
      status: 200,
      json: async () => ({
        status: "ok",
        data: { assessments: [assessment] },
      }),
      path,
    });

    await expect(loadRollout(request)).resolves.toEqual([assessment]);
  });

  it("rejects a response that could turn unavailable impact into zero", async () => {
    const request = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        status: "ok",
        data: {
          assessments: [
            {
              ...assessment,
              impacts: [
                {
                  ...assessment.impacts[0],
                  evidenceState: "unavailable",
                  affectedMessages: 0,
                },
              ],
            },
          ],
        },
      }),
    });

    await expect(loadRollout(request)).rejects.toThrow("The rollout response was invalid.");
  });

  it("rejects sender remediation that is not volume-ranked", async () => {
    const request = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        status: "ok",
        data: {
          assessments: [
            {
              ...assessment,
              senderRemediations: [
                {
                  ...assessment.senderRemediations[0],
                  rank: 1,
                  messageCount: 25,
                },
                {
                  ...assessment.senderRemediations[0],
                  rank: 2,
                  sourceIp: "192.0.2.12",
                  messageCount: 700,
                },
              ],
            },
          ],
        },
      }),
    });

    await expect(loadRollout(request)).rejects.toThrow("The rollout response was invalid.");
  });

  it("renders a conservative hold without presenting missing evidence as zero", () => {
    const summary = renderToStaticMarkup(createElement(RolloutView, { assessments: [assessment] }));
    expect(summary).toContain("Rollout &amp; enforcement");
    const markup = renderDetail(assessment);
    expect(markup).toContain("Cannot evaluate");
    expect(markup).toContain("19 of 30 minimum days observed");
    expect(markup).toContain("Impact unavailable");
    expect(markup).toContain("unavailable, not zero");
    expect(markup).toContain("Observe at least 30 days");
    expect(markup).toContain("v=DMARC1; p=quarantine; t=n");
    expect(markup).not.toContain("Advance policy");
    expect(markup).toContain('href="/reports"');
  });

  it("renders named source blockers once with a usable remediation link", () => {
    const entityAssessment = {
      ...assessment,
      readiness: {
        ...assessment.readiness,
        state: "not-ready",
        blockingSourceCount: 1,
        basis: "One named source requires a decision.",
      },
      blockers: [
        {
          ...assessment.blockers[0],
          id: "source-entity-decision:catalogue:fictional-mail",
          kind: "source-entity-decision",
          messageCount: 700,
          sourceEntityKey: "catalogue:fictional-mail",
          sourceEntityName: "Fictional Mail",
          detail: "Fictional Mail has no authorized or forwarder decision.",
          remediation: "Review Fictional Mail as one source entity.",
          remediationHref: "/sources",
        },
      ],
      senderRemediations: [],
    };

    const markup = renderDetail(entityAssessment);

    expect(markup).toContain("Not ready · 1 blocker");
    expect(markup.match(/<h4[^>]*>Fictional Mail<\/h4>/gu)).toHaveLength(1);
    expect(markup).toContain("Decision needed");
    expect(markup).not.toContain('data-status="fail"');
    expect(markup).toContain("Review remediation");
    expect(markup).toContain('href="/sources"');
  });

  it("frames an already-enforcing domain as maintain and verify", () => {
    const enforcing = {
      ...assessment,
      currentStage: {
        ...assessment.currentStage,
        kind: "reject",
        policy: "reject",
      },
      nextStep: null,
      nextAction: null,
      readiness: { ...assessment.readiness, state: "maintain-and-verify" },
    };

    const markup = renderDetail(enforcing);

    expect(markup).toContain("Maintain and verify · 1 blocker");
    expect(markup).not.toContain("Not yet");
  });

  it("renders volume-ranked exact remediation with platform guidance", () => {
    const markup = renderDetail(assessment);

    expect(markup).toContain("Blocking sender remediation");
    expect(markup).toContain("Priority 1");
    expect(markup).toContain("700 messages");
    expect(markup).toContain("In progress");
    expect(markup).toContain("include:_spf.example.invalid");
    expect(markup).toContain("Authentication setup for Fictional Mail");
    expect(markup).toContain('href="https://docs.example.invalid/authentication"');
    expect(markup).toContain('href="/sources/192.0.2.11#platform-remediation"');
  });

  it("explains missing sender DNS once while marking each affected address", () => {
    const missing = {
      ...assessment.senderRemediations[0],
      availability: "unavailable",
      exactRecords: [],
      detail:
        "The exact record is unavailable from stored evidence; obtain it from the sender owner rather than guessing.",
    };
    const markup = renderDetail({
      ...assessment,
      senderRemediations: [
        missing,
        { ...missing, sourceIp: "192.0.2.12" },
        { ...assessment.senderRemediations[0], sourceIp: "192.0.2.13" },
      ],
    });
    expect(markup).toContain("include:_spf.example.invalid");
    expect(markup).not.toContain("Exact SPF or DKIM record unavailable");
    expect(markup).not.toContain("obtain it from the sender owner rather than guessing");
    expect(markup.match(/aria-label="When a DNS value is not available"/gu)).toHaveLength(1);
    expect(markup.match(/Ask whoever manages the sender/gu)).toHaveLength(1);
    expect(markup.match(/>DNS value not available</gu)).toHaveLength(2);
  });

  it("keeps seeded blocking-sender links and unavailable remediation explicit", () => {
    const seededBlockingSender = {
      ...assessment.senderRemediations[0],
      sourceIp: "192.0.2.54",
      messageCount: 60,
      blockerKinds: ["source-entity-authentication"],
    };
    const seededUnavailableSender = {
      ...assessment.senderRemediations[0],
      rank: 2,
      sourceIp: "192.0.2.56",
      messageCount: 37,
      blockerKinds: ["source-entity-decision"],
      decision: "uncategorized",
      progress: "needs-review",
      availability: "unavailable",
      platform: null,
      exactRecords: [],
      detail:
        "The exact record is unavailable from stored evidence; obtain it from the sender owner rather than guessing.",
    };
    const markup = renderDetail({
      ...assessment,
      readiness: {
        ...assessment.readiness,
        state: "not-ready",
        blockingSourceCount: 2,
      },
      senderRemediations: [seededBlockingSender, seededUnavailableSender],
    });

    expect(markup).toContain('href="/sources/192.0.2.54#platform-remediation"');
    expect(markup).toContain("include:_spf.example.invalid");
    expect(markup).toContain('href="/sources/192.0.2.56#platform-remediation"');
    expect(markup).toContain("DNS value not available");
    expect(markup).not.toContain("Authenticate Microsoft 365");
  });

  it("encodes each blocking sender before linking to platform remediation", () => {
    const sourceIp = "2001:db8::11";
    expect(sourceRemediationHref(sourceIp)).toBe(
      "/sources/2001%3Adb8%3A%3A11#platform-remediation",
    );
    const markup = renderDetail({
      ...assessment,
      senderRemediations: [{ ...assessment.senderRemediations[0], sourceIp }],
    });
    expect(markup).toContain('href="/sources/2001%3Adb8%3A%3A11#platform-remediation"');
  });

  it("renders unavailable guidance and an illegitimate dismissal as distinct progress", () => {
    const unavailable = {
      ...assessment.senderRemediations[0],
      decision: "uncategorized",
      progress: "needs-review",
      availability: "unavailable",
      platform: null,
      exactRecords: [],
      detail: "The exact record is unavailable from stored evidence.",
    };
    const dismissed = {
      ...unavailable,
      rank: null,
      blocking: false,
      sourceIp: "192.0.2.12",
      sender: "unwanted.example.invalid",
      messageCount: 25,
      blockerKinds: [],
      decision: "unauthorized",
      progress: "dismissed-illegitimate",
      detail: "The durable source decision records this sender as unauthorized.",
    };
    const markup = renderDetail({ ...assessment, senderRemediations: [unavailable, dismissed] });

    expect(markup.match(/>DNS value not available</gu)).toHaveLength(1);
    expect(markup).toContain("Dismissed as illegitimate");
    expect(markup).toContain("dismissed from remediation, not counted as fixed");
    expect(markup).toContain('href="/sources/192.0.2.12#platform-remediation"');
  });

  it("renders accessible copy controls for proposed and sender exact DNS records", () => {
    const withDkimAndSpf = {
      ...assessment,
      senderRemediations: [
        {
          ...assessment.senderRemediations[0],
          exactRecords: [
            ...assessment.senderRemediations[0].exactRecords,
            {
              kind: "dkim-record",
              recordName: "selector._domainkey.example.invalid",
              recordType: "TXT",
              value: "v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA",
              instruction: "Publish the DKIM selector record for this sender.",
              provenance: "stored-dkim-snapshot",
              observedAt: "2026-08-20T00:00:00.000Z",
            },
          ],
        },
      ],
    };
    const markup = renderDetail(withDkimAndSpf);

    expect(markup).toContain('aria-label="Copy value for _dmarc.example.invalid DNS name"');
    expect(markup).toContain('aria-label="Copy value for _dmarc.example.invalid DNS value"');
    expect(markup).toContain('aria-label="Copy value for @ DNS name (192.0.2.11)"');
    expect(markup).toContain('aria-label="Copy value for @ DNS value (192.0.2.11)"');
    expect(markup).toContain(
      'aria-label="Copy value for selector._domainkey.example.invalid DNS name (192.0.2.11)"',
    );
    expect(markup).toContain(
      'aria-label="Copy value for selector._domainkey.example.invalid DNS value (192.0.2.11)"',
    );
    expect(markup).toContain('href="/sources/192.0.2.11#platform-remediation"');

    const withoutRecords = renderDetail({
      ...assessment,
      nextAction: null,
      senderRemediations: [
        {
          ...assessment.senderRemediations[0],
          availability: "unavailable",
          exactRecords: [],
        },
      ],
    });
    // Updated for trustheader/trustheader#179: the guided DMARC editor always offers a preview copy control,
    // while proposed rollout and sender exact DNS records must still omit their copy controls when absent.
    expect(withoutRecords).not.toContain(`Copy value for _dmarc.${assessment.policyDomain}`);
    expect(withoutRecords).not.toContain("Copy value for @ DNS");
  });
});

describe("rollout v2 findings contract", () => {
  it("marks findings while retaining the record handoff without an apply action", () => {
    const markup = renderDetail(assessment);

    expect(markup).toContain('data-v2-findings="rollout"');
    expect(markup).toContain("This view does not change policy.");
    expect(markup).not.toContain("Apply stage");
  });
});
