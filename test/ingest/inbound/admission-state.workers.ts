import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { InboundAdmissionState } from "../../../src/ingest/inbound/admission-state";

const limits = {
  tenantQuotaBytesPerDay: 10,
  tenantRateMessagesPerMinute: 100,
  tenantCardinalityMessagesPerDay: 100,
  noveltyReserveMessagesPerDay: 10,
  noveltyReserveBytesPerDay: 1,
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
          correspondentKey: key(index),
          rawSize: 1,
          receivedAt,
          limits,
        }),
      ),
    );

    expect(reservations.filter((result) => result.decision === "admit")).toHaveLength(10);
    expect(
      reservations.filter(
        (result) => result.decision === "reject" && result.reason === "quota-exhausted",
      ),
    ).toHaveLength(2);
  });

  it("keeps rate and daily-cardinality windows independently bounded", async () => {
    const admission = stub("tenant-independent-windows");
    const rateLimits = {
      ...limits,
      tenantQuotaBytesPerDay: 100,
      tenantRateMessagesPerMinute: 2,
      tenantCardinalityMessagesPerDay: 3,
      noveltyReserveMessagesPerDay: 1,
    };

    await expect(reserve(admission, key(1), receivedAt, rateLimits)).resolves.toMatchObject({
      decision: "admit",
    });
    await expect(reserve(admission, key(2), receivedAt, rateLimits)).resolves.toMatchObject({
      decision: "admit",
    });
    await expect(reserve(admission, key(3), receivedAt, rateLimits)).resolves.toMatchObject({
      decision: "reject",
      reason: "rate-limited",
      bound: "rate",
      consumingCorrespondentKey: key(1),
    });
    await expect(
      reserve(admission, key(4), "2026-08-26T12:01:00.000Z", rateLimits),
    ).resolves.toMatchObject({
      decision: "admit",
    });
    await expect(
      reserve(admission, key(5), "2026-08-26T12:02:00.000Z", rateLimits),
    ).resolves.toMatchObject({
      decision: "reject",
      reason: "cardinality-exhausted",
      bound: "cardinality",
      consumingCorrespondentKey: key(1),
    });
  });
});

function stub(name: string): DurableObjectStub<InboundAdmissionState> {
  return (env as unknown as TestEnvironment).INBOUND_ADMISSION_STATE.getByName(name);
}

function reserve(
  admission: DurableObjectStub<InboundAdmissionState>,
  correspondentKey: string,
  at: string,
  admissionLimits = limits,
) {
  return admission.reserve({
    tenantId: "tenant-independent-windows",
    correspondentKey,
    rawSize: 1,
    receivedAt: at,
    limits: admissionLimits,
  });
}

function key(index: number): string {
  return `inbound-admission-v1:${index.toString(16).padStart(64, "0")}`;
}

interface TestEnvironment {
  readonly INBOUND_ADMISSION_STATE: DurableObjectNamespace<InboundAdmissionState>;
}
