import { describe, expect, it, vi } from "vitest";
import type { LookalikeFinding } from "../../../src/assessment/checks/lookalike";
import {
  type CertificateTransparencyObservationWriter,
  persistReturnedCtSubdomains,
} from "../../../src/features/subdomains/repository";

describe("certificate-transparency subdomain persistence", () => {
  it("persists only subdomain names actually returned in CT issuance evidence", async () => {
    const recordCertificateTransparency = vi.fn<
      CertificateTransparencyObservationWriter["recordCertificateTransparency"]
    >(() => Promise.resolve());
    const findings: readonly LookalikeFinding[] = [
      {
        key: "issuance-a",
        candidates: ["lookalike.invalid"],
        techniques: ["homoglyph"],
        source: "primary",
        issuance: {
          id: "issuance-a",
          tbsSha256: null,
          certSha256: null,
          dnsNames: [
            "mail.example.invalid",
            "*.portal.example.invalid",
            "example.invalid",
            "unrelated.invalid",
          ],
          notBefore: "2026-08-01T00:00:00.000Z",
          notAfter: "2026-09-01T00:00:00.000Z",
          observedAt: "2026-08-24T10:00:00.000Z",
        },
      },
    ];

    await expect(
      persistReturnedCtSubdomains(
        { recordCertificateTransparency },
        "tenant-a",
        "example.invalid",
        findings,
      ),
    ).resolves.toBe(2);
    expect(recordCertificateTransparency).toHaveBeenCalledWith("tenant-a", "example.invalid", [
      {
        subdomain: "mail.example.invalid",
        firstObservedAt: "2026-08-24T10:00:00.000Z",
        lastObservedAt: "2026-08-24T10:00:00.000Z",
      },
      {
        subdomain: "portal.example.invalid",
        firstObservedAt: "2026-08-24T10:00:00.000Z",
        lastObservedAt: "2026-08-24T10:00:00.000Z",
      },
    ]);
  });
});
