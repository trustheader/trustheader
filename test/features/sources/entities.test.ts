import { describe, expect, it } from "vitest";

import {
  blockerCountBySource,
  resolveSourceEntityIdentity,
  shouldShowAddressesByDefault,
  sourceEntityCompliance,
} from "../../../src/features/sources/entities";

describe("named source entities", () => {
  it("resolves catalogue, confirmed PSL base domain, weak ASN, then unresolved in order", () => {
    const common = {
      ip: "192.0.2.1",
      providerKey: null,
      ptr: null,
      ptrConfirmed: false,
      asn: null,
      networkOperator: null,
    };
    const publicSuffixIndex = { organisationalDomain: () => "example.invalid" };
    expect(
      resolveSourceEntityIdentity({ ...common, providerKey: "google-workspace" }),
    ).toMatchObject({
      key: "catalogue:google-workspace",
      attribution: "catalogue",
      weak: false,
    });
    expect(
      resolveSourceEntityIdentity({
        ...common,
        ptr: "outbound.mail.example.invalid",
        ptrConfirmed: true,
        asn: 64500,
        publicSuffixIndex,
      }),
    ).toMatchObject({ key: "domain:example.invalid", attribution: "ptr-base-domain", weak: false });
    expect(
      resolveSourceEntityIdentity({
        ...common,
        ptr: "outbound.mail.example.invalid",
        ptrConfirmed: false,
        asn: 64500,
        networkOperator: "Example network",
        publicSuffixIndex,
      }),
    ).toEqual({
      key: "asn:64500",
      name: "Example network",
      attribution: "asn-weak",
      weak: true,
    });
    expect(
      resolveSourceEntityIdentity({
        ...common,
        ptr: "outbound.mail.example.invalid",
        ptrConfirmed: false,
        publicSuffixIndex,
      }),
    ).toEqual({
      key: "address:192.0.2.1",
      name: "192.0.2.1",
      attribution: "unresolved",
      weak: false,
    });
    expect(
      resolveSourceEntityIdentity({ ...common, asn: 64500, networkOperator: "Example network" }),
    ).toEqual({
      key: "asn:64500",
      name: "Example network",
      attribution: "asn-weak",
      weak: true,
    });
    expect(resolveSourceEntityIdentity(common)).toMatchObject({
      key: "address:192.0.2.1",
      attribution: "unresolved",
    });
  });

  it("computes honest compliance and blocker counts per entity", () => {
    expect(sourceEntityCompliance(9, 10)).toBe(90);
    expect(sourceEntityCompliance(0, 0)).toBeNull();
    expect(
      blockerCountBySource([
        entity("authorized"),
        entity("forwarder"),
        entity("uncategorized"),
        entity("unauthorized"),
      ]),
    ).toBe(2);
  });

  it("shows addresses by default only for unknown or failing entities", () => {
    expect(shouldShowAddressesByDefault({ attribution: "catalogue", compliancePercent: 100 })).toBe(
      false,
    );
    expect(
      shouldShowAddressesByDefault({ attribution: "unresolved", compliancePercent: 100 }),
    ).toBe(true);
    expect(
      shouldShowAddressesByDefault({ attribution: "ptr-base-domain", compliancePercent: 99 }),
    ).toBe(true);
  });
});

function entity(decision: "authorized" | "forwarder" | "uncategorized" | "unauthorized") {
  return {
    key: decision,
    name: decision,
    attribution: "catalogue" as const,
    weak: false,
    decision,
    proposedDecision: null,
    decisionConflict: null,
    messageCount: 1,
    compliancePercent: 100,
    addresses: [],
    showAddressesByDefault: false,
  };
}
