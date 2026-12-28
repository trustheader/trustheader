import { describe, expect, it, vi } from "vitest";

import {
  MAX_SCHEDULED_PORTFOLIO_DOMAINS_PER_TENANT,
  runPortfolioMonitoring,
} from "../../src/workers/processor";

describe("scheduled portfolio monitoring", () => {
  it("keeps one registry serial and bounds dependency checks within the per-tenant bound", async () => {
    const events: string[] = [];
    const active = { registration: 0, dependencies: 0 };
    const maximumActive = { registration: 0, dependencies: 0 };
    const work = async (provider: "registration" | "dependencies", target: string) => {
      active[provider] += 1;
      maximumActive[provider] = Math.max(maximumActive[provider], active[provider]);
      events.push(`${provider}:${target}`);
      await Promise.resolve();
      active[provider] -= 1;
    };

    const result = await runPortfolioMonitoring({
      listTenantIds: async () => ["tenant-a", "tenant-b"],
      listActiveDomains: async (tenantId) =>
        Array.from(
          { length: MAX_SCHEDULED_PORTFOLIO_DOMAINS_PER_TENANT + 1 },
          (_, index) => `${tenantId}-${String(index)}.example`,
        ),
      readRotationOffset: async () => 0,
      writeRotationOffset: async () => undefined,
      groupByRegistry: oneRegistry,
      refreshRegistration: async (tenantId, domain) => {
        await work("registration", `${tenantId}:${domain}`);
        return undefined;
      },
      checkDependencies: async (tenantId, domain) => {
        await work("dependencies", `${tenantId}:${domain}`);
      },
      scheduleAlertEvaluation: async () => undefined,
    });

    expect(maximumActive).toEqual({ registration: 1, dependencies: 3 });
    expect(result).toEqual({
      tenants: 2,
      domains: MAX_SCHEDULED_PORTFOLIO_DOMAINS_PER_TENANT * 2,
      registrationNoRdapService: 0,
      registrationUnavailable: 0,
      dependencyUnavailable: 0,
      truncatedTenants: 2,
      stoppedEarly: false,
    });
    for (const provider of ["registration", "dependencies"]) {
      expect(events.filter((event) => event.startsWith(provider)).slice(0, 2)).toEqual([
        `${provider}:tenant-a:tenant-a-0.example`,
        `${provider}:tenant-a:tenant-a-1.example`,
      ]);
    }
  });

  it("isolates an unavailable external observation without skipping later domains", async () => {
    const visited: string[] = [];
    const result = await runPortfolioMonitoring({
      listTenantIds: async () => ["tenant-a"],
      listActiveDomains: async () => ["first.example", "second.example"],
      readRotationOffset: async () => 0,
      writeRotationOffset: async () => undefined,
      groupByRegistry: oneRegistry,
      refreshRegistration: async (_tenantId, domain) => {
        if (domain === "first.example") throw new Error("RDAP unavailable");
        visited.push(`registration:${domain}`);
        return undefined;
      },
      checkDependencies: async (_tenantId, domain) => {
        visited.push(`dependencies:${domain}`);
        if (domain === "second.example") throw new Error("DNS unavailable");
      },
      scheduleAlertEvaluation: async () => undefined,
    });

    expect(result).toEqual({
      tenants: 1,
      domains: 2,
      registrationNoRdapService: 0,
      registrationUnavailable: 1,
      dependencyUnavailable: 1,
      truncatedTenants: 0,
      stoppedEarly: false,
    });
    // Registrations and dependency checks interleave, so only the set matters.
    expect([...visited].sort()).toEqual([
      "dependencies:first.example",
      "dependencies:second.example",
      "registration:second.example",
    ]);
  });

  it("counts no-service separately without losing permanent or transient failures", async () => {
    const result = await runPortfolioMonitoring({
      listTenantIds: async () => ["tenant-a"],
      listActiveDomains: async () => [
        "missing.example",
        "transient.example",
        "permanent.example",
        "absent.example",
      ],
      readRotationOffset: async () => 0,
      writeRotationOffset: async () => undefined,
      groupByRegistry: oneRegistry,
      refreshRegistration: async (_tenantId, domain) => {
        if (domain === "missing.example") return "no-rdap-service";
        if (domain === "permanent.example") return "permanent-failure";
        if (domain === "absent.example") return "not-found";
        return "unavailable";
      },
      checkDependencies: async () => undefined,
      scheduleAlertEvaluation: async () => undefined,
    });

    expect(result).toEqual({
      tenants: 1,
      domains: 4,
      registrationNoRdapService: 1,
      registrationUnavailable: 3,
      dependencyUnavailable: 0,
      truncatedTenants: 0,
      stoppedEarly: false,
    });
  });

  it("wakes alert evaluation once per tenant only for established dependency transitions", async () => {
    const scheduled: string[] = [];
    const checkedAt = "2026-08-28T05:00:00.000Z";
    const state = (
      domain: string,
      status: "healthy" | "hard-failure" | "transient-unreachable",
      previousStatus: "healthy" | "hard-failure" | "transient-unreachable" | null,
    ) => ({
      policyDomain: domain,
      kind: "spf-include" as const,
      dependency: `spf.${domain}`,
      status,
      detail: "shape-only observation",
      checkedAt,
      stateChangedAt: checkedAt,
      previousStatus,
    });

    await runPortfolioMonitoring({
      listTenantIds: async () => ["tenant-initial", "tenant-transition", "tenant-unavailable"],
      listActiveDomains: async (tenantId) =>
        tenantId === "tenant-transition"
          ? ["first.example", "second.example"]
          : [`${tenantId}.example`],
      readRotationOffset: async () => 0,
      writeRotationOffset: async () => undefined,
      groupByRegistry: oneRegistry,
      refreshRegistration: async () => undefined,
      checkDependencies: async (tenantId, domain) => {
        if (tenantId === "tenant-unavailable") throw new Error("DNS unavailable");
        if (tenantId === "tenant-initial") return [state(domain, "healthy", null)];
        return [state(domain, "hard-failure", "healthy")];
      },
      scheduleAlertEvaluation: async (tenantId) => {
        scheduled.push(tenantId);
      },
    });

    expect(scheduled).toEqual(["tenant-transition"]);
  });

  it("wakes alert evaluation once after a non-initial registration transition", async () => {
    const scheduled: string[] = [];

    await runPortfolioMonitoring({
      listTenantIds: async () => ["tenant-registration"],
      listActiveDomains: async () => ["initial.example", "transition.example"],
      readRotationOffset: async () => 0,
      writeRotationOffset: async () => undefined,
      groupByRegistry: oneRegistry,
      refreshRegistration: async (_tenantId, domain) => domain === "transition.example",
      checkDependencies: async () => undefined,
      scheduleAlertEvaluation: async (tenantId) => {
        scheduled.push(tenantId);
      },
    });

    expect(scheduled).toEqual(["tenant-registration"]);
  });

  it("does not wake alert evaluation for an initial registration observation", async () => {
    const scheduled: string[] = [];

    await runPortfolioMonitoring({
      listTenantIds: async () => ["tenant-registration"],
      listActiveDomains: async () => ["initial.example"],
      readRotationOffset: async () => 0,
      writeRotationOffset: async () => undefined,
      groupByRegistry: oneRegistry,
      refreshRegistration: async () => false,
      checkDependencies: async () => undefined,
      scheduleAlertEvaluation: async (tenantId) => {
        scheduled.push(tenantId);
      },
    });

    expect(scheduled).toEqual([]);
  });

  it("rotates a bounded portfolio so later domains are not permanently starved", async () => {
    const candidates = Array.from(
      { length: MAX_SCHEDULED_PORTFOLIO_DOMAINS_PER_TENANT + 1 },
      (_, index) => `domain-${String(index).padStart(2, "0")}.example`,
    );
    const visited: string[] = [];
    let offset = 0;
    const dependencies = {
      listTenantIds: async () => ["tenant-a"],
      listActiveDomains: async () => candidates,
      readRotationOffset: async () => offset,
      writeRotationOffset: async (_tenantId: string, nextOffset: number) => {
        offset = nextOffset;
      },
      groupByRegistry: oneRegistry,
      refreshRegistration: async (_tenantId: string, domain: string) => {
        visited.push(domain);
        return undefined;
      },
      checkDependencies: async () => undefined,
      scheduleAlertEvaluation: async () => undefined,
    };

    await runPortfolioMonitoring(dependencies);
    await runPortfolioMonitoring(dependencies);

    expect(new Set(visited)).toEqual(new Set(candidates));
    expect(visited.slice(MAX_SCHEDULED_PORTFOLIO_DOMAINS_PER_TENANT, 35)).toEqual([
      "domain-32.example",
      "domain-00.example",
      "domain-01.example",
    ]);
  });

  it("persists partial rotation progress when the budget expires mid-slice so repeated runs advance", async () => {
    const candidates = [
      "domain-0.example",
      "domain-1.example",
      "domain-2.example",
      "domain-3.example",
    ];
    let offset = 0;
    const visited: string[] = [];
    const dependencies = {
      listTenantIds: async () => ["tenant-a"],
      listActiveDomains: async () => candidates,
      readRotationOffset: async () => offset,
      writeRotationOffset: async (_tenantId: string, nextOffset: number) => {
        offset = nextOffset;
      },
      groupByRegistry: oneRegistry,
      refreshRegistration: async (_tenantId: string, domain: string) => {
        visited.push(domain);
        return undefined;
      },
      checkDependencies: async () => undefined,
      scheduleAlertEvaluation: async () => undefined,
    };

    for (let run = 0; run < candidates.length; run += 1) {
      let checksInRun = 0;
      const checkBudget = () => {
        checksInRun += 1;
        // Allow tenant check + 1 domain check, then exhaust budget before domain 2.
        if (checksInRun >= 3) {
          throw new Error("portfolio budget exhausted");
        }
      };
      await expect(runPortfolioMonitoring(dependencies, checkBudget)).rejects.toThrow(
        "portfolio budget exhausted",
      );
    }

    expect(visited).toEqual(candidates);
    expect(offset).toBe(0);
  });

  it("does not advance the cursor when budget expires before any domain is attempted", async () => {
    let offset = 2;
    let writes = 0;
    let checks = 0;
    await expect(
      runPortfolioMonitoring(
        {
          listTenantIds: async () => ["tenant-a"],
          listActiveDomains: async () => ["d0.example", "d1.example", "d2.example"],
          readRotationOffset: async () => offset,
          writeRotationOffset: async (_tenantId, nextOffset) => {
            writes += 1;
            offset = nextOffset;
          },
          groupByRegistry: oneRegistry,
          refreshRegistration: async () => undefined,
          checkDependencies: async () => undefined,
          scheduleAlertEvaluation: async () => undefined,
        },
        () => {
          checks += 1;
          if (checks >= 2) throw new Error("portfolio budget exhausted");
        },
      ),
    ).rejects.toThrow("portfolio budget exhausted");

    expect(writes).toBe(0);
    expect(offset).toBe(2);
  });

  it("finishes dependency checks while a rate-limited registry is backing off", async () => {
    vi.useFakeTimers();
    try {
      const candidates = Array.from({ length: 6 }, (_, index) => `d${String(index)}.example`);
      const checked: string[] = [];
      const run = runPortfolioMonitoring({
        listTenantIds: async () => ["tenant-a"],
        listActiveDomains: async () => candidates,
        readRotationOffset: async () => 0,
        writeRotationOffset: async () => undefined,
        groupByRegistry: oneRegistry,
        refreshRegistration: async (_tenantId, domain) => {
          await delay(domain === "d0.example" ? 1_000 : 10);
          return undefined;
        },
        checkDependencies: async (_tenantId, domain) => {
          await delay(100);
          checked.push(domain);
          return undefined;
        },
        scheduleAlertEvaluation: async () => undefined,
      });
      await vi.advanceTimersByTimeAsync(700);
      expect(checked).toEqual(candidates);
      await vi.runAllTimersAsync();
      await expect(run).resolves.toMatchObject({ domains: 6, stoppedEarly: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops cleanly with a lookup in progress and still wakes alerts for finished work", async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      const listed: string[] = [];
      let offset = 0;
      const run = runPortfolioMonitoring(
        {
          listTenantIds: async () => ["tenant-a", "tenant-b"],
          listActiveDomains: async (tenantId) => {
            listed.push(tenantId);
            return ["d0.example", "d1.example", "d2.example"];
          },
          readRotationOffset: async () => 0,
          writeRotationOffset: async (_tenantId, nextOffset) => {
            offset = nextOffset;
          },
          groupByRegistry: oneRegistry,
          refreshRegistration: async (_tenantId, domain) => {
            calls.push(domain);
            if (domain === "d0.example") return true;
            await delay(10_000);
            return "unavailable";
          },
          checkDependencies: async () => undefined,
          scheduleAlertEvaluation: async (tenantId) => {
            calls.push(`wake:${tenantId}`);
          },
        },
        undefined,
        1_000,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(run).resolves.toMatchObject({
        domains: 2,
        registrationUnavailable: 0,
        stoppedEarly: true,
      });
      // The late answer for the abandoned lookup must not start the next domain.
      await vi.runAllTimersAsync();
      expect(calls).toEqual(["d0.example", "d1.example", "wake:tenant-a"]);
      expect(offset).toBe(2);
      // The second tenant is listed so its domains can be recorded as skipped.
      expect(listed).toEqual(["tenant-a", "tenant-b"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("looks up other registries while a rate-limited one stays serial", async () => {
    vi.useFakeTimers();
    try {
      const candidates = ["a0.slow", "b1.fast", "c2.slow", "d3.other", "e4.fast"];
      const active = new Map<string, number>();
      const finished: string[] = [];
      let sharedRegistry = false;
      const run = runPortfolioMonitoring({
        listTenantIds: async () => ["tenant-a"],
        listActiveDomains: async () => candidates,
        readRotationOffset: async () => 0,
        writeRotationOffset: async () => undefined,
        groupByRegistry: async () => [["a0.slow", "c2.slow"], ["b1.fast", "e4.fast"], ["d3.other"]],
        refreshRegistration: async (_tenantId, domain) => {
          const registry = domain.split(".")[1] ?? "";
          const running = (active.get(registry) ?? 0) + 1;
          active.set(registry, running);
          sharedRegistry ||= running > 1;
          await delay(registry === "slow" ? 13_000 : 100);
          active.set(registry, running - 1);
          finished.push(domain);
          return undefined;
        },
        checkDependencies: async () => undefined,
        scheduleAlertEvaluation: async () => undefined,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect([...finished].sort()).toEqual(["b1.fast", "d3.other", "e4.fast"]);
      await vi.advanceTimersByTimeAsync(25_000);
      await expect(run).resolves.toMatchObject({ domains: 5, stoppedEarly: false });
      expect(sharedRegistry).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes from the first unchecked domain when a later registry finished first", async () => {
    vi.useFakeTimers();
    try {
      let offset = 0;
      const run = runPortfolioMonitoring(
        {
          listTenantIds: async () => ["tenant-a"],
          listActiveDomains: async () => ["a0.slow", "b1.slow", "c2.fast"],
          readRotationOffset: async () => 0,
          writeRotationOffset: async (_tenantId, nextOffset) => {
            offset = nextOffset;
          },
          groupByRegistry: async () => [["a0.slow", "b1.slow"], ["c2.fast"]],
          refreshRegistration: async (_tenantId, domain) => {
            if (domain.endsWith(".slow")) await delay(10_000);
            return undefined;
          },
          checkDependencies: async () => undefined,
          scheduleAlertEvaluation: async () => undefined,
        },
        undefined,
        1_000,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(run).resolves.toMatchObject({ domains: 2, stoppedEarly: true });
      expect(offset).toBe(1);
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }
  });
});

const oneRegistry = async (domains: readonly string[]) => [domains];

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
