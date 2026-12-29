import { describe, expect, it } from "vitest";

import {
  HostedSpfValidationError,
  packHostedSpfCidrs,
  proposeHostedSpfTail,
  proveHostedSpfGraph,
} from "../../../src/features/hosted-spf";
import {
  createInMemoryHostedSpfControlPlane,
  FakeHostedSpfPublisher,
} from "../../support/hosted-spf";

describe("hosted SPF tail transformation", () => {
  it("inserts one opaque tail include immediately before the preserved terminal policy", () => {
    expect(
      proposeHostedSpfTail(
        ["v=spf1 ip4:8.8.8.0/24 include:sender.example.invalid ~all"],
        "opaque._spf.reporting.example.invalid",
      ),
    ).toEqual({
      before: "v=spf1 ip4:8.8.8.0/24 include:sender.example.invalid ~all",
      after:
        "v=spf1 ip4:8.8.8.0/24 include:sender.example.invalid include:opaque._spf.reporting.example.invalid ~all",
    });
  });

  it.each([
    [["v=spf1 -all", "v=spf1 include:a.example.invalid -all"]],
    [["v=spf1 include:a.example.invalid redirect=b.example.invalid"]],
    [["v=spf1 include:%{d}.example.invalid -all"]],
    [["v=spf1 -all ip4:8.8.8.8"]],
  ])("refuses ambiguous or unsafe parent records", (records) => {
    expect(() => proposeHostedSpfTail(records, "opaque._spf.reporting.example.invalid")).toThrow(
      HostedSpfValidationError,
    );
  });

  it("refuses a duplicate tail regardless of SPF term case", () => {
    expect(() =>
      proposeHostedSpfTail(
        ["v=spf1 INCLUDE:OPAQUE._SPF.REPORTING.EXAMPLE.INVALID -all"],
        "opaque._spf.reporting.example.invalid",
      ),
    ).toThrow(/already present/u);
  });
});

describe("hosted SPF graph proof", () => {
  it("proves a complete graph with room for exactly one tail lookup", async () => {
    const proof = await proveHostedSpfGraph({
      root: "policy.example.invalid",
      nodes: [
        {
          domain: "policy.example.invalid",
          records: ["v=spf1 include:a.example.invalid include:b.example.invalid -all"],
        },
        { domain: "a.example.invalid", records: ["v=spf1 a -all"], addressCounts: { a: 2 } },
        { domain: "b.example.invalid", records: ["v=spf1 ip4:8.8.8.0/24 -all"] },
      ],
    });

    expect(proof).toMatchObject({ lookupCountBefore: 3, lookupCountAfter: 4, voidLookupCount: 0 });
    expect(proof.graphProofSha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("fails closed on cycles, missing address bounds, void excess, and a ten-lookup parent", async () => {
    const includeChain = Array.from(
      { length: 10 },
      (_, index) => `n${String(index)}.example.invalid`,
    );
    await expect(
      proveHostedSpfGraph({
        root: "policy.example.invalid",
        nodes: [
          {
            domain: "policy.example.invalid",
            records: [`v=spf1 ${includeChain.map((name) => `include:${name}`).join(" ")} -all`],
          },
          ...includeChain.map((domain) => ({ domain, records: ["v=spf1 -all"] })),
        ],
      }),
    ).rejects.toThrow(/lookup budget/u);

    await expect(
      proveHostedSpfGraph({
        root: "a.example.invalid",
        nodes: [
          { domain: "a.example.invalid", records: ["v=spf1 include:b.example.invalid -all"] },
          { domain: "b.example.invalid", records: ["v=spf1 include:a.example.invalid -all"] },
        ],
      }),
    ).rejects.toThrow(/cycle/u);

    await expect(
      proveHostedSpfGraph({
        root: "policy.example.invalid",
        nodes: [{ domain: "policy.example.invalid", records: ["v=spf1 mx -all"] }],
      }),
    ).rejects.toThrow(/address bound/u);

    await expect(
      proveHostedSpfGraph({
        root: "policy.example.invalid",
        nodes: [
          {
            domain: "policy.example.invalid",
            records: ["v=spf1 include:a.example.invalid -all"],
            voidLookups: 3,
          },
          { domain: "a.example.invalid", records: ["v=spf1 -all"] },
        ],
      }),
    ).rejects.toThrow(/void lookup/u);
  });

  it("hashes address bounds independently of object insertion order", async () => {
    const common: Parameters<typeof proveHostedSpfGraph>[0] = {
      root: "policy.example.invalid",
      nodes: [
        {
          domain: "policy.example.invalid",
          records: ["v=spf1 a mx -all"],
          addressCounts: { a: 1, mx: 2 },
        },
      ],
    };
    const reordered: Parameters<typeof proveHostedSpfGraph>[0] = {
      root: "policy.example.invalid",
      nodes: [
        {
          domain: "policy.example.invalid",
          records: ["v=spf1 a mx -all"],
          addressCounts: { mx: 2, a: 1 },
        },
      ],
    };
    await expect(proveHostedSpfGraph(common)).resolves.toMatchObject(
      await proveHostedSpfGraph(reordered),
    );
  });
});

describe("hosted SPF CIDR packing", () => {
  it("canonicalises and sorts one deterministic single-RR answer", () => {
    expect(packHostedSpfCidrs(["2001:4860:4860::8888/32", "8.8.8.8/24", "1.1.1.1/32"])).toEqual({
      sourceCidrs: ["1.1.1.1/32", "8.8.8.0/24", "2001:4860::/32"],
      txtValue: "v=spf1 ip4:1.1.1.1/32 ip4:8.8.8.0/24 ip6:2001:4860::/32 -all",
      characterStrings: ["v=spf1 ip4:1.1.1.1/32 ip4:8.8.8.0/24 ip6:2001:4860::/32 -all"],
      ttl: 300,
    });
  });

  it.each([
    "10.0.0.0/8",
    "192.0.2.0/24",
    "2001:db8::/32",
    "::ffff:192.0.2.1/128",
    "8.8.8.8/33",
    "not-an-ip",
  ])("refuses unsafe CIDR %s", (cidr) =>
    expect(() => packHostedSpfCidrs([cidr])).toThrow(HostedSpfValidationError),
  );

  it("rejects duplicates and oversized answers instead of truncating or adding an include", () => {
    expect(() => packHostedSpfCidrs(["8.8.8.8/24", "8.8.8.0/24"])).toThrow(/duplicate/u);
    const many = Array.from({ length: 200 }, (_, index) => {
      const second = 16 + Math.floor(index / 256);
      const third = index % 256;
      return `11.${String(second)}.${String(third)}.1/32`;
    });
    expect(() => packHostedSpfCidrs(many)).toThrow(/size/u);
  });
});

describe("credential-free reconciliation and staged exit", () => {
  it("activates only after exact authoritative and independent recursive read-back", async () => {
    const packed = packHostedSpfCidrs(["8.8.8.0/24"]);
    const publisher = new FakeHostedSpfPublisher();
    const control = createInMemoryHostedSpfControlPlane("tenant-a", publisher);
    control.createTarget({ targetId: "opaque-target", policyDomain: "policy.example.invalid" });
    control.requestRevision({ revisionId: "revision-1", targetId: "opaque-target", packed });

    publisher.recursiveOverride = { values: ["v=spf1 -all"], ttl: 300 };
    await expect(control.reconcile("opaque-target", "revision-1")).rejects.toThrow(/recursive/u);
    expect(control.getTarget("opaque-target")).toMatchObject({
      status: "failed",
      activeRevisionId: null,
      desiredRevisionId: "revision-1",
    });

    publisher.recursiveOverride = null;
    await control.reconcile("opaque-target", "revision-1");
    expect(control.getTarget("opaque-target")).toMatchObject({
      status: "active",
      activeRevisionId: "revision-1",
    });
    expect(publisher.calls).toEqual([
      {
        targetId: "opaque-target",
        revisionId: "revision-1",
        expectedCurrentValues: [],
        proposedValues: [packed.txtValue],
      },
      {
        targetId: "opaque-target",
        revisionId: "revision-1",
        expectedCurrentValues: [packed.txtValue],
        proposedValues: [packed.txtValue],
      },
    ]);
  });

  it("preserves the last known-good revision on provider and rollback failure", async () => {
    const publisher = new FakeHostedSpfPublisher();
    const control = createInMemoryHostedSpfControlPlane("tenant-a", publisher);
    control.createTarget({ targetId: "opaque-target", policyDomain: "policy.example.invalid" });
    control.requestRevision({
      revisionId: "revision-1",
      targetId: "opaque-target",
      packed: packHostedSpfCidrs(["8.8.8.0/24"]),
    });
    await control.reconcile("opaque-target", "revision-1");
    control.requestRevision({
      revisionId: "revision-2",
      targetId: "opaque-target",
      packed: packHostedSpfCidrs(["1.1.1.0/24"]),
    });
    publisher.failure = "provider-unavailable";
    await expect(control.reconcile("opaque-target", "revision-2")).rejects.toThrow(
      /provider-unavailable/u,
    );
    expect(control.getTarget("opaque-target")?.activeRevisionId).toBe("revision-1");

    control.requestRollback("opaque-target", "revision-1", "rollback-1");
    await expect(control.reconcile("opaque-target", "rollback-1")).rejects.toThrow();
    expect(control.getTarget("opaque-target")?.activeRevisionId).toBe("revision-1");
  });

  it("exports a portable snapshot, retains DNS through grace, and requires explicit cleanup", async () => {
    const publisher = new FakeHostedSpfPublisher();
    const control = createInMemoryHostedSpfControlPlane("tenant-a", publisher);
    control.createTarget({ targetId: "opaque-target", policyDomain: "policy.example.invalid" });
    control.requestRevision({
      revisionId: "revision-1",
      targetId: "opaque-target",
      packed: packHostedSpfCidrs(["8.8.8.0/24"]),
    });
    await control.reconcile("opaque-target", "revision-1");

    const exit = control.stageExit("opaque-target", new Date("2026-08-25T00:00:00Z"));
    expect(exit).toMatchObject({
      portableRecord: "v=spf1 ip4:8.8.8.0/24 -all",
      cleanupAfter: "2026-09-24T00:00:00.000Z",
      cleanupExplicitlyRequired: true,
    });
    expect(() => control.requestRollback("opaque-target", "revision-1", "rollback-1")).toThrow(
      /exiting/u,
    );
    control.confirmPortableRecord("opaque-target");
    await expect(
      control.cleanup("opaque-target", new Date("2026-09-23T23:59:59Z")),
    ).rejects.toThrow(/grace/u);
    expect(publisher.removedTargets).toEqual([]);
    await control.cleanup("opaque-target", new Date("2026-09-24T00:00:00Z"));
    expect(publisher.removedTargets).toEqual(["opaque-target"]);
  });

  it("refuses a rollback revision identifier that already exists", async () => {
    const publisher = new FakeHostedSpfPublisher();
    const control = createInMemoryHostedSpfControlPlane("tenant-a", publisher);
    control.createTarget({ targetId: "opaque-target", policyDomain: "policy.example.invalid" });
    control.requestRevision({
      revisionId: "revision-1",
      targetId: "opaque-target",
      packed: packHostedSpfCidrs(["8.8.8.0/24"]),
    });
    await control.reconcile("opaque-target", "revision-1");
    expect(() => control.requestRollback("opaque-target", "revision-1", "revision-1")).toThrow(
      /already exists/u,
    );
  });
});
