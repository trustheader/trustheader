import { describe, expect, it, vi } from "vitest";

import {
  createCentralReportAddress,
  createExternalAuthorizationRecord,
  generateReportToken,
  isRecipientWithinReportingDomain,
  createIngestAddressDirectory,
  resolveIngestRecipient,
  type IngestAddressDirectoryRow,
} from "../../src/ingest/addressing";

const token = "000102030405060708090a0b0c0d0e0f1011121314151617";
const centralRoute: IngestAddressDirectoryRow = {
  tenant_id: "tenant-a",
  policy_domain: "policy.example",
  ingest_mode: "central",
  address_kind: "central-token",
  address_key: token,
  state: "active",
};

describe("ingest addressing", () => {
  it.each([
    ["TOKEN@REPORTS.EXAMPLE.", "reports.example", true],
    ["token@tenant.reports.example", "reports.example", true],
    ["token@example", "reports.example", false],
    ["token@notifications.example", "reports.example", false],
    ["", "reports.example", false],
    ["not-an-address", "reports.example", false],
  ])("classifies envelope recipient %s against %s", (recipient, reportingDomain, expected) => {
    expect(isRecipientWithinReportingDomain(recipient, reportingDomain)).toBe(expected);
  });

  it("generates an email-safe report token with 192 bits of randomness", () => {
    const generated = generateReportToken((bytes) => {
      bytes.forEach((_, index) => {
        bytes[index] = index;
      });
      return bytes;
    });

    expect(generated).toBe(token);
  });

  it("derives a stable catch-all address from the persisted token", () => {
    expect(createCentralReportAddress(token, "Reports.Example.")).toBe(`${token}@reports.example`);
  });

  it("builds the external-report authorization record in the destination zone", () => {
    expect(createExternalAuthorizationRecord("policy.example", "reports.example")).toEqual({
      name: "policy.example._report._dmarc.reports.example",
      value: "v=DMARC1;",
    });
  });

  it("converts an internationalized policy domain to its DNS A-label", () => {
    expect(createExternalAuthorizationRecord("bücher.example", "reports.example")).toMatchObject({
      name: "xn--bcher-kva.example._report._dmarc.reports.example",
    });
  });

  it.each(["policy.example\\attacker.example", "127.1", "192.0.2.1"])(
    "rejects a confusing non-domain authorization name: %s",
    (domain) => {
      expect(() => createExternalAuthorizationRecord(domain, "reports.example")).toThrow(
        "external authorization domains are invalid",
      );
    },
  );

  it.each([`${token}@reports.example`, `aggregate+${token}@reports.example`])(
    "resolves the central token in %s to its tenant and domain",
    async (envelopeTo) => {
      const all = vi.fn().mockResolvedValue([centralRoute]);
      const directory = createIngestAddressDirectory({ all });
      await expect(
        resolveIngestRecipient({ tenantId: "tenant-a", envelopeTo }, directory, "reports.example"),
      ).resolves.toEqual({
        status: "resolved",
        tenantId: "tenant-a",
        policyDomain: "policy.example",
        ingestMode: "central",
      });
      expect(all).toHaveBeenCalledWith(
        expect.objectContaining({ params: ["central-token", token] }),
      );
    },
  );

  it("resolves per-zone delivery from the recipient domain", async () => {
    const perZoneRoute: IngestAddressDirectoryRow = {
      tenant_id: "tenant-b",
      policy_domain: "mail.example",
      ingest_mode: "per-zone",
      address_kind: "per-zone-domain",
      address_key: "mail.example",
      state: "active",
    };
    const all = vi.fn().mockResolvedValue([perZoneRoute]);
    const directory = createIngestAddressDirectory({ all });
    await expect(
      resolveIngestRecipient(
        { tenantId: "tenant-b", envelopeTo: "reports@mail.example" },
        directory,
        "reports.example",
      ),
    ).resolves.toEqual({
      status: "resolved",
      tenantId: "tenant-b",
      policyDomain: "mail.example",
      ingestMode: "per-zone",
    });
    expect(all).toHaveBeenCalledWith(
      expect.objectContaining({ params: ["per-zone-domain", "mail.example"] }),
    );
  });

  it.each(["bad local@reports.example", "reports+not-a-token@reports.example"])(
    "rejects malformed recipient %s before looking up a route",
    async (envelopeTo) => {
      const resolve = vi.fn();
      await expect(
        resolveIngestRecipient(
          { tenantId: "tenant-a", envelopeTo },
          { resolve },
          "reports.example",
        ),
      ).resolves.toEqual({ status: "unknown" });
      expect(resolve).not.toHaveBeenCalled();
    },
  );

  it("distinguishes a removed route from a token that was never known", async () => {
    const all = vi
      .fn()
      .mockResolvedValueOnce([{ ...centralRoute, state: "removed" }])
      .mockResolvedValueOnce([]);
    const directory = createIngestAddressDirectory({ all });
    const unknownToken = "f".repeat(48);
    await expect(
      resolveIngestRecipient(
        { tenantId: "tenant-a", envelopeTo: `${token}@reports.example` },
        directory,
        "reports.example",
      ),
    ).resolves.toEqual({ status: "removed" });
    await expect(
      resolveIngestRecipient(
        { tenantId: "tenant-a", envelopeTo: `${unknownToken}@reports.example` },
        directory,
        "reports.example",
      ),
    ).resolves.toEqual({ status: "unknown" });
    expect(all).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: ["central-token", unknownToken] }),
    );
  });
});
