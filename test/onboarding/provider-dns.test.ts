import { describe, expect, it, vi } from "vitest";

import {
  publishCustomerDnsRecords,
  type DnsReadbackResolver,
  type ProviderDnsClient,
} from "../../src/onboarding/provider-dns";

const customerRecord = {
  kind: "dmarc-policy" as const,
  name: "_dmarc.child.policy.example",
  type: "TXT" as const,
  value: "v=DMARC1; p=none; rua=mailto:reports@policy.example",
  publishedBy: "customer" as const,
  rationale: "Synthetic customer-zone record.",
};

describe("provider DNS onboarding", () => {
  it("keeps raw records as the primary flow when no provider client is configured", async () => {
    const resolver = readbackResolver();

    await expect(
      publishCustomerDnsRecords({
        domain: "child.policy.example",
        records: [customerRecord],
        resolver,
      }),
    ).resolves.toEqual({
      status: "raw-records",
      records: [customerRecord],
      reason: "provider-unavailable",
    });

    expect(resolver.query).not.toHaveBeenCalled();
  });

  it("uses the most-specific controlled zone for a subdomain", async () => {
    const client = providerClient({
      zones: [
        { id: "example-zone", name: "example" },
        { id: "policy-zone", name: "policy.example" },
      ],
      records: [customerRecord],
    });
    const resolver = readbackResolver({
      status: "present",
      values: [customerRecord.value],
    });

    await expect(
      publishCustomerDnsRecords({
        domain: "child.policy.example",
        records: [customerRecord],
        client,
        resolver,
      }),
    ).resolves.toEqual({
      status: "confirmed",
      zone: { id: "policy-zone", name: "policy.example" },
      records: [customerRecord],
      published: [],
    });

    expect(client.listRecords).toHaveBeenCalledWith("policy-zone", {
      name: "_dmarc.child.policy.example",
      type: "TXT",
      value: customerRecord.value,
    });
    expect(client.createRecord).not.toHaveBeenCalled();
  });

  it("rejects a customer record outside the monitored domain before resolving zones", async () => {
    const client = providerClient({
      zones: [{ id: "example-zone", name: "example" }],
    });

    await expect(
      publishCustomerDnsRecords({
        domain: "child.policy.example",
        records: [{ ...customerRecord, name: "_dmarc.other.example" }],
        client,
        resolver: readbackResolver(),
      }),
    ).rejects.toThrow("does not belong to the monitored domain");

    expect(client.listZones).not.toHaveBeenCalled();
    expect(client.createRecord).not.toHaveBeenCalled();
  });

  it("reports a domain outside the token-scoped zones without writing records", async () => {
    const client = providerClient({
      zones: [{ id: "other-zone", name: "other.example" }],
    });
    const resolver = readbackResolver();

    await expect(
      publishCustomerDnsRecords({
        domain: "child.policy.example",
        records: [customerRecord],
        client,
        resolver,
      }),
    ).resolves.toEqual({
      status: "zone-not-in-scope",
      domain: "child.policy.example",
      records: [customerRecord],
    });

    expect(client.listRecords).not.toHaveBeenCalled();
    expect(client.createRecord).not.toHaveBeenCalled();
    expect(resolver.query).not.toHaveBeenCalled();
  });

  it("creates each missing exact customer record once", async () => {
    const client = providerClient({
      zones: [{ id: "policy-zone", name: "policy.example" }],
    });
    const resolver = readbackResolver({
      status: "present",
      values: [customerRecord.value],
    });

    await expect(
      publishCustomerDnsRecords({
        domain: "child.policy.example",
        records: [customerRecord],
        client,
        resolver,
      }),
    ).resolves.toMatchObject({
      status: "confirmed",
      published: [customerRecord],
    });

    expect(client.createRecord).toHaveBeenCalledTimes(1);
    expect(client.createRecord).toHaveBeenCalledWith("policy-zone", {
      name: "_dmarc.child.policy.example",
      type: "TXT",
      value: customerRecord.value,
    });
  });

  it("leaves a differing DMARC policy pending even if the resolver sees the expected value", async () => {
    const client = providerClient({
      zones: [{ id: "policy-zone", name: "policy.example" }],
      records: [
        { ...customerRecord, value: "v=DMARC1; p=quarantine; rua=mailto:reports@policy.example" },
      ],
    });
    await expect(
      publishCustomerDnsRecords({
        domain: "child.policy.example",
        records: [customerRecord],
        client,
        resolver: readbackResolver({ status: "present", values: [customerRecord.value] }),
      }),
    ).resolves.toMatchObject({ status: "unconfirmed", published: [], pending: [customerRecord] });
    expect(client.createRecord).not.toHaveBeenCalled();
  });

  it("adds the expected TXT value alongside unrelated TXT values", async () => {
    const client = providerClient({
      zones: [{ id: "policy-zone", name: "policy.example" }],
      records: [
        {
          name: customerRecord.name,
          type: "TXT",
          value: "site-verification=example",
        },
      ],
    });

    await publishCustomerDnsRecords({
      domain: "child.policy.example",
      records: [customerRecord],
      client,
      resolver: readbackResolver({
        status: "present",
        values: [customerRecord.value],
      }),
    });

    expect(client.createRecord).toHaveBeenCalledTimes(1);
    expect(client.createRecord).toHaveBeenCalledWith("policy-zone", {
      name: customerRecord.name,
      type: "TXT",
      value: customerRecord.value,
    });
  });

  it.each([
    { label: "is absent", response: { status: "absent" as const } },
    { label: "is unresolved", response: { status: "unresolved" as const } },
    {
      label: "contains two DMARC policies",
      response: {
        status: "present" as const,
        values: [customerRecord.value, "v=DMARC1; p=reject"],
      },
    },
    {
      label: "does not contain the exact expected TXT value",
      response: { status: "present" as const, values: ["v=DMARC1; p=reject"] },
    },
  ])("does not confirm publication when DNS $label", async ({ response }) => {
    const client = providerClient({
      zones: [{ id: "policy-zone", name: "policy.example" }],
      records: [customerRecord],
    });

    await expect(
      publishCustomerDnsRecords({
        domain: "child.policy.example",
        records: [customerRecord],
        client,
        resolver: readbackResolver(response),
      }),
    ).resolves.toMatchObject({
      status: "unconfirmed",
      published: [],
      pending: [customerRecord],
    });
  });

  it("does not confirm publication when read-back is unavailable", async () => {
    const client = providerClient({
      zones: [{ id: "policy-zone", name: "policy.example" }],
      records: [customerRecord],
    });
    const resolver: DnsReadbackResolver = {
      query: vi.fn().mockRejectedValue(new Error("synthetic resolver outage")),
    };

    await expect(
      publishCustomerDnsRecords({
        domain: "child.policy.example",
        records: [customerRecord],
        client,
        resolver,
      }),
    ).resolves.toMatchObject({
      status: "unconfirmed",
      pending: [customerRecord],
    });
  });

  it("does not confirm publication without an independent read-back resolver", async () => {
    const client = providerClient({
      zones: [{ id: "policy-zone", name: "policy.example" }],
      records: [customerRecord],
    });

    await expect(
      publishCustomerDnsRecords({
        domain: "child.policy.example",
        records: [customerRecord],
        client,
      }),
    ).resolves.toMatchObject({
      status: "unconfirmed",
      pending: [customerRecord],
    });
  });
});

function providerClient(
  options: {
    zones?: readonly { id: string; name: string }[];
    records?: readonly { name: string; type: "TXT"; value: string }[];
  } = {},
): ProviderDnsClient {
  return {
    listZones: vi.fn().mockResolvedValue(options.zones ?? []),
    listRecords: vi.fn().mockResolvedValue(options.records ?? []),
    createRecord: vi.fn(),
  };
}

function readbackResolver(
  response: { status: "present" | "absent" | "unresolved"; values?: readonly string[] } = {
    status: "unresolved",
  },
): DnsReadbackResolver {
  return { query: vi.fn().mockResolvedValue(response) };
}
