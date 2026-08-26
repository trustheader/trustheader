import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { InboundAdmissionState } from "../../../src/ingest/inbound/admission-state";

const limits = {
  tenantQuotaBytesPerDay: 10,
  tenantRateMessagesPerMinute: 100,
  tenantCardinalityMessagesPerDay: 100,
};
const receivedAt = "2026-08-26T12:00:00.000Z";

describe("inbound admission Durable Object", () => {
  it("serializes independent edge stubs for one tenant into one atomic quota", async () => {
    const firstEdge = stub("tenant-shared-admission");
    const secondEdge = stub("tenant-shared-admission");
    const reservations = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        (index % 2 === 0 ? firstEdge : secondEdge).reserve({
          tenantId: "tenant-shared-admission",
          rawSize: 1,
          receivedAt,
          limits,
        }),
      ),
    );

    expect(reservations.filter((result) => result === "admit")).toHaveLength(10);
    expect(reservations.filter((result) => result === "quota-exhausted")).toHaveLength(2);
  });

  it("keeps rate and daily-cardinality windows independently bounded", async () => {
    const admission = stub("tenant-independent-windows");
    const rateLimits = {
      ...limits,
      tenantRateMessagesPerMinute: 2,
      tenantCardinalityMessagesPerDay: 3,
    };

    await expect(reserve(admission, receivedAt, rateLimits)).resolves.toBe("admit");
    await expect(reserve(admission, receivedAt, rateLimits)).resolves.toBe("admit");
    await expect(reserve(admission, receivedAt, rateLimits)).resolves.toBe("rate-limited");
    await expect(reserve(admission, "2026-08-26T12:01:00.000Z", rateLimits)).resolves.toBe("admit");
    await expect(reserve(admission, "2026-08-26T12:02:00.000Z", rateLimits)).resolves.toBe(
      "cardinality-exhausted",
    );
  });
});

function stub(name: string): DurableObjectStub<InboundAdmissionState> {
  return (env as unknown as TestEnvironment).INBOUND_ADMISSION_STATE.getByName(name);
}

function reserve(
  admission: DurableObjectStub<InboundAdmissionState>,
  at: string,
  admissionLimits = limits,
) {
  return admission.reserve({
    tenantId: "tenant-independent-windows",
    rawSize: 1,
    receivedAt: at,
    limits: admissionLimits,
  });
}

interface TestEnvironment {
  readonly INBOUND_ADMISSION_STATE: DurableObjectNamespace<InboundAdmissionState>;
}
