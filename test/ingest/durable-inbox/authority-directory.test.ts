import { describe, expect, it, vi } from "vitest";

import { createDurableInboxAuthorityDirectory } from "../../../src/ingest/durable-inbox/authority-directory";

const token = "000102030405060708090a0b0c0d0e0f1011121314151617";
const identity = {
  kind: "central-token" as const,
  reportToken: token,
  recipientDomain: "reports.example.invalid",
};

describe("durable inbox authority directory", () => {
  it("requires exactly one active exact row and derives a stable full-row revision", async () => {
    const row = activeRow();
    const all = vi.fn(() => Promise.resolve([row]));
    const directory = createDurableInboxAuthorityDirectory({ all });

    const first = await directory.resolveExact(identity);
    const second = await directory.resolveExact(identity);

    expect(first).toEqual(second);
    expect(first).toMatchObject({
      status: "resolved",
      authority: {
        tenantId: "tenant-a",
        recipientId: `central-token:${token}`,
        revision: expect.stringMatching(/^ingest-address-v1:[a-f0-9]{64}$/u),
      },
    });
    expect(all).toHaveBeenCalledWith(expect.stringContaining("FROM ingest_address"), [
      "central-token",
      token,
    ]);
  });

  it("changes the revision when the authoritative row changes", async () => {
    const rows = [activeRow(), { ...activeRow(), updated_at: "2026-08-29T00:01:00.000Z" }];
    const directory = createDurableInboxAuthorityDirectory({
      all: () => Promise.resolve([rows.shift()]),
    });

    const first = await directory.resolveExact(identity);
    const second = await directory.resolveExact(identity);

    expect(first.status).toBe("resolved");
    expect(second.status).toBe("resolved");
    if (first.status === "resolved" && second.status === "resolved") {
      expect(first.authority.revision).not.toBe(second.authority.revision);
    }
  });

  it.each([
    ["duplicate active", [activeRow(), { ...activeRow(), tenant_id: "tenant-b" }], "ambiguous"],
    ["inactive", [{ ...activeRow(), state: "inactive" }], "inactive"],
    ["removed", [{ ...activeRow(), state: "removed" }], "removed"],
    ["missing", [], "unknown"],
  ] as const)("fails closed for %s authority", async (_label, rows, status) => {
    const directory = createDurableInboxAuthorityDirectory({
      all: () => Promise.resolve(rows),
    });
    await expect(directory.resolveExact(identity)).resolves.toEqual({ status });
  });

  it("returns unavailable for storage failure or malformed authoritative data", async () => {
    const failed = createDurableInboxAuthorityDirectory({
      all: () => Promise.reject(new Error("D1 unavailable")),
    });
    await expect(failed.resolveExact(identity)).resolves.toEqual({ status: "unavailable" });

    const malformed = createDurableInboxAuthorityDirectory({
      all: () => Promise.resolve([{ ...activeRow(), address_key: "attacker-selected" }]),
    });
    await expect(malformed.resolveExact(identity)).resolves.toEqual({ status: "unavailable" });
  });
});

function activeRow() {
  return {
    tenant_id: "tenant-a",
    policy_domain: "policy.example.invalid",
    ingest_mode: "central" as const,
    address_kind: "central-token" as const,
    address_key: token,
    state: "active" as const,
    updated_at: "2026-08-29T00:00:00.000Z",
  };
}
