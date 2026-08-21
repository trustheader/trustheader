import { expect, it } from "vitest";

import observedSelectorCheck from "../../src/assessment/checks/dkim/observed";
import { createAssessmentOrchestrator } from "../../src/assessment/orchestrator";
import { createCheckRegistry } from "../../src/assessment/registry";
import type { DnsResponse, Resolver } from "../../src/shared/resolver";
import { listDkimSelectorObservations } from "../../src/storage/dkim-selectors";

it("feeds tenant-scoped stored selectors into DKIM checks automatically", async () => {
  const observations = await listDkimSelectorObservations(
    {
      all: () =>
        Promise.resolve([
          {
            domain: "example.invalid",
            selector: "active",
            source_ip: "192.0.2.1",
            first_seen: 1,
            last_seen: 2,
          },
        ]),
    },
    "tenant-a",
    "example.invalid",
  );
  const resolver: Resolver = {
    query(): Promise<DnsResponse> {
      return Promise.resolve({
        transport: "json",
        resolver: "primary",
        message: { Status: 3 },
      });
    },
  };
  const registry = createCheckRegistry({
    "./checks/dkim/observed": { default: observedSelectorCheck },
  });

  const result = await createAssessmentOrchestrator(registry).runOnDemand({
    domain: "example.invalid",
    resolver,
    dkimSelectorObservations: observations,
  });

  expect(result.completeness).toBe("complete");
  expect(result.findings).toEqual([
    expect.objectContaining({
      checkId: "dkim-observed-selector-records",
      status: "fail",
      observed: "active: missing",
    }),
  ]);
  expect(result.findings[0]?.detail).toContain("192.0.2.1");
});
