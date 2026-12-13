import { describe, expect, it, vi } from "vitest";

import {
  type CORRESPONDENT_POSTURE_CHECK_IDS,
  type CorrespondentAssessmentCandidate,
  type CorrespondentPostureRepository,
  createCorrespondentPostureScheduledHandler,
  createRegistryCorrespondentPostureCheckRunner,
  type StoredCorrespondentPosture,
  summarizeCorrespondentPosture,
} from "../../../src/features/inbound/posture";
import type { AssessmentContext, Check, Finding } from "../../../src/shared/types";

describe("correspondent posture assessment", () => {
  it("runs the existing registered check identities and makes execution failure unavailable", async () => {
    const dmarc = check("dmarc-policy", () => Promise.resolve(strongFindings()[0] as Finding));
    const mtaSts = check("tls-mta-sts", () => Promise.reject(new Error("resolver unavailable")));
    const context = { domain: "mail.example" } as AssessmentContext;
    const contextForDomain = vi.fn(() => context);
    const runner = createRegistryCorrespondentPostureCheckRunner(
      { checks: [mtaSts, dmarc] },
      contextForDomain,
    );

    const findings = await runner.run("MAIL.EXAMPLE.", ["dmarc-policy", "tls-mta-sts"]);

    expect(contextForDomain).toHaveBeenCalledWith("mail.example");
    expect(findings.map(({ checkId }) => checkId)).toEqual(["dmarc-policy", "tls-mta-sts"]);
    expect(findings[1]).toMatchObject({ status: "error", observed: null });
  });

  it("selects the highest-volume correspondents deterministically and never exceeds the daily budget", async () => {
    const repository = memoryRepository([
      { domain: "z.example", volume: 7 },
      { domain: "b.example", volume: 9 },
      { domain: "a.example", volume: 9 },
      { domain: "c.example", volume: 2 },
    ]);
    const run = vi.fn((_domain: string, checkIds: typeof CORRESPONDENT_POSTURE_CHECK_IDS) => {
      expect(checkIds).toEqual(["dmarc-policy", "tls-mta-sts"]);
      return Promise.resolve(strongFindings());
    });
    const scheduled = createCorrespondentPostureScheduledHandler({
      repository,
      checks: { run },
      assessmentBudget: 2,
      clock: () => new Date("2026-08-26T03:17:00.000Z"),
    });

    const first = await scheduled("tenant-a");
    const second = await scheduled("tenant-a");

    expect(first.postures.map((posture) => posture.correspondentDomain)).toEqual([
      "a.example",
      "b.example",
    ]);
    expect(first.assessed).toBe(2);
    expect(second).toMatchObject({ assessed: 0, budgetExhausted: true });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("honours an operator selection in canonical domain order", async () => {
    const repository = memoryRepository([
      { domain: "popular.example", volume: 100 },
      { domain: "z.example", volume: 1 },
      { domain: "a.example", volume: 2 },
    ]);
    const run = vi.fn(() => Promise.resolve(strongFindings()));
    const scheduled = createCorrespondentPostureScheduledHandler({
      repository,
      checks: { run },
      assessmentBudget: 3,
      selectedDomains: ["Z.EXAMPLE.", "a.example"],
    });

    const result = await scheduled("tenant-a");

    expect(result.postures.map((posture) => posture.correspondentDomain)).toEqual([
      "a.example",
      "z.example",
    ]);
    expect(run).not.toHaveBeenCalledWith("popular.example", expect.anything());
  });

  it("keeps skipped and unavailable checks out of the score instead of treating them as passes", () => {
    expect(
      summarizeCorrespondentPosture({
        tenantId: "tenant-a",
        correspondentDomain: "mail.example",
        assessedAt: "2026-08-26T03:17:00.000Z",
        previousScore: 80,
        findings: [
          finding("dmarc-policy", "skipped", null, "Dependency unavailable."),
          finding("tls-mta-sts", "pass", "mode=enforce; max_age=604800", "Available."),
        ],
      }),
    ).toMatchObject({
      dmarcRecordValidity: "unavailable",
      dmarcPolicyStrength: "unavailable",
      mtaStsState: "enforced",
      score: null,
      previousScore: 80,
      regressionDetected: false,
    });
  });

  it("does not label a structurally failing enforce policy as enforced", () => {
    const dmarc = strongFindings()[0];
    if (dmarc === undefined) throw new Error("Strong DMARC fixture is missing.");
    expect(
      summarizeCorrespondentPosture({
        tenantId: "tenant-a",
        correspondentDomain: "mail.example",
        assessedAt: "2026-08-26T03:17:00.000Z",
        previousScore: null,
        findings: [
          dmarc,
          finding(
            "tls-mta-sts",
            "fail",
            "mode=enforce; max_age=604800",
            "A published MX host is not covered.",
          ),
        ],
      }),
    ).toMatchObject({ mtaStsState: "malformed", score: 70 });
  });

  it("emits an alert-consumable event only for a comparable score regression", async () => {
    const repository = memoryRepository([{ domain: "mail.example", volume: 3 }]);
    await repository.save(storedPosture("tenant-a", "mail.example", 100));
    const scheduled = createCorrespondentPostureScheduledHandler({
      repository,
      checks: {
        run: () =>
          Promise.resolve([
            finding(
              "dmarc-policy",
              "warn",
              "current generation; policy none; test mode n; existing subdomains uncovered; non-existent subdomains uncovered",
              "Weak policy.",
            ),
            finding("tls-mta-sts", "info", null, "No MTA-STS discovery record was found."),
          ]),
      },
      assessmentBudget: 1,
      clock: () => new Date("2026-08-26T03:17:00.000Z"),
    });

    const result = await scheduled("tenant-a");

    expect(result.postures[0]).toMatchObject({ score: 20, previousScore: 100 });
    expect(result.regressionEvents).toEqual([
      {
        ruleType: "correspondent-posture-regression",
        eventType: "correspondent-posture-regression",
        tenantId: "tenant-a",
        correspondentDomain: "mail.example",
        previousScore: 100,
        score: 20,
        observedAt: "2026-08-26T03:17:00.000Z",
      },
    ]);
  });

  it("passes the tenant through every persistence operation and rejects blank tenants", async () => {
    const repository = memoryRepository([{ domain: "mail.example", volume: 1 }]);
    const scheduled = createCorrespondentPostureScheduledHandler({
      repository,
      checks: { run: () => Promise.resolve(strongFindings()) },
      assessmentBudget: 1,
    });

    await scheduled(" tenant-a ");
    expect(repository.list).toBeDefined();
    await expect(scheduled(" ")).rejects.toThrow("tenant is required");
    expect(repository.calls).toEqual([
      ["listCandidates", "tenant-a"],
      ["reserve", "tenant-a"],
      ["load", "tenant-a"],
      ["save", "tenant-a"],
    ]);
  });

  it("does not score a failing malformed DMARC record as valid reject", () => {
    const posture = summarizeCorrespondentPosture({
      tenantId: "tenant-a",
      correspondentDomain: "mail.example",
      assessedAt: "2026-08-26T03:17:00.000Z",
      previousScore: null,
      findings: [
        finding(
          "dmarc-policy",
          "fail",
          "malformed; policy reject; duplicate p tag",
          "Malformed DMARC record.",
        ),
        finding("tls-mta-sts", "pass", "mode=enforce; max_age=604800", "Valid."),
      ],
    });
    expect(posture.dmarcRecordValidity).toBe("malformed");
    expect(posture.dmarcPolicyStrength).toBe("none");
    expect(posture.score).toBe(30);
  });

  it("preserves previousScore across a transient DNS error so a subsequent regression is detected", async () => {
    const repository = memoryRepository([{ domain: "mail.example", volume: 10 }]);
    await repository.save(storedPosture("tenant-a", "mail.example", 100));

    let runNumber = 0;
    const scheduled = createCorrespondentPostureScheduledHandler({
      repository,
      checks: {
        run: () => {
          runNumber += 1;
          if (runNumber === 1) {
            return Promise.resolve([
              finding("dmarc-policy", "error", null, "Transient DNS failure."),
              finding("tls-mta-sts", "error", null, "Transient DNS failure."),
            ]);
          }
          return Promise.resolve([
            finding(
              "dmarc-policy",
              "warn",
              "current generation; policy none; test mode n",
              "Weakened.",
            ),
            finding("tls-mta-sts", "warn", null, "No MTA-STS discovery record"),
          ]);
        },
      },
      assessmentBudget: 2,
      clock: () =>
        new Date(runNumber === 0 ? "2026-08-26T03:17:00.000Z" : "2026-08-27T03:17:00.000Z"),
    });

    const transient = await scheduled("tenant-a");
    expect(transient.postures[0]).toMatchObject({ score: null, previousScore: 100 });

    const regressed = await scheduled("tenant-a");
    expect(regressed.postures[0]).toMatchObject({
      score: 20,
      previousScore: 100,
      regressionDetected: true,
    });
    expect(regressed.regressionEvents).toHaveLength(1);
  });
});

interface MemoryRepository extends CorrespondentPostureRepository {
  readonly calls: (readonly [string, string])[];
}

function memoryRepository(
  candidates: readonly CorrespondentAssessmentCandidate[],
): MemoryRepository {
  const calls: (readonly [string, string])[] = [];
  const postures = new Map<string, StoredCorrespondentPosture>();
  const budget = new Map<string, number>();
  return {
    calls,
    listCandidates(tenantId, selectedDomains, limit) {
      calls.push(["listCandidates", tenantId]);
      const selected = new Set(selectedDomains);
      return Promise.resolve(
        candidates
          .filter(({ domain }) => selected.size === 0 || selected.has(domain))
          .sort((left, right) =>
            selected.size > 0
              ? left.domain.localeCompare(right.domain)
              : right.volume - left.volume || left.domain.localeCompare(right.domain),
          )
          .slice(0, limit),
      );
    },
    tryReserveDailyAssessment(tenantId, budgetDate, limit) {
      calls.push(["reserve", tenantId]);
      const key = `${tenantId}:${budgetDate}`;
      const used = budget.get(key) ?? 0;
      if (used >= limit) return Promise.resolve(false);
      budget.set(key, used + 1);
      return Promise.resolve(true);
    },
    load(tenantId, correspondentDomain) {
      calls.push(["load", tenantId]);
      return Promise.resolve(postures.get(`${tenantId}:${correspondentDomain}`) ?? null);
    },
    save(posture) {
      calls.push(["save", posture.tenantId]);
      postures.set(`${posture.tenantId}:${posture.correspondentDomain}`, posture);
      return Promise.resolve();
    },
    list(tenantId) {
      return Promise.resolve(
        [...postures.values()].filter((posture) => posture.tenantId === tenantId),
      );
    },
  };
}

function strongFindings(): readonly Finding[] {
  return [
    finding(
      "dmarc-policy",
      "pass",
      "current generation; policy reject; test mode n; existing subdomains reject; non-existent subdomains reject",
      "Valid.",
    ),
    finding("tls-mta-sts", "pass", "mode=enforce; max_age=604800", "Valid."),
  ];
}

function finding(
  checkId: string,
  status: Finding["status"],
  observed: string | null,
  detail: string,
): Finding {
  return { checkId, status, observed, expected: null, detail };
}

function storedPosture(
  tenantId: string,
  correspondentDomain: string,
  score: number,
): StoredCorrespondentPosture {
  return {
    tenantId,
    correspondentDomain,
    assessedAt: "2026-08-25T03:17:00.000Z",
    dmarcRecordValidity: "valid",
    dmarcPolicyStrength: "reject",
    mtaStsState: "enforced",
    score,
    previousScore: null,
    regressionDetected: false,
  };
}

function check(id: string, run: Check["run"]): Check {
  return {
    id,
    category: id === "dmarc-policy" ? "dmarc" : "tls",
    severity: "critical",
    title: id,
    rationale: id,
    remediation: id,
    run,
  };
}
