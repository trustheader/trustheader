import { createHash } from "node:crypto";

import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createD1HostedSpfService,
  HostedSpfPublicationError,
  refreshHostedSpf,
} from "../../../src/features/hosted-spf/service";
import { migratedDatabase } from "../../support/migrated-database";

const FIRST_OPERATION = "01J6Y2R7N9Q4B8C3D5F6G7H8JK";
const SECOND_OPERATION = "01J6Y2R7N9Q4B8C3D5F6G7H8KM";

describe("D1 hosted SPF service", () => {
  let sqlite;

  beforeEach(() => {
    sqlite = migratedDatabase();
    sqlite.exec(`
      INSERT INTO tenant (tenant_id, name, created_at)
      VALUES ('tenant-a', 'Tenant A', '2026-08-26T00:00:00.000Z');
      INSERT INTO monitored_domain
        (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
      VALUES
        ('tenant-a', 'example.invalid', '2026-08-26T00:00:00.000Z', 'central', 'token', 1);
    `);
  });

  afterEach(() => sqlite.close());

  function automaticService(records, publisher) {
    return createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher,
      resolver: {
        query: async (name) => ({
          transport: "json",
          message: { Status: 0, Answer: [{ type: 16, data: records[name] }] },
        }),
      },
    });
  }
  const automaticInput = {
    tenantId: "tenant-a",
    policyDomain: "example.invalid",
    actor: "operator",
    operationId: FIRST_OPERATION,
    automatic: true,
  };
  it("bounds retained provider paths including redirect and repeated dynamic lookups", async () => {
    const records = {
      "example.invalid": "v=spf1 ip4:8.8.8.0/24 include:outer.invalid -all",
      "outer.invalid": "v=spf1 redirect=inner.invalid",
      "inner.invalid": "v=spf1 " + "exists:%{i}.example.invalid ".repeat(8) + "-all",
    };
    const publisher = exactPublisher(vi.fn().mockResolvedValue({ status: "verified" }));
    const service = automaticService(records, publisher);
    await expect(service.publish(automaticInput)).rejects.toThrow(/lookup limit/);
    expect(publisher.applyExactValue).not.toHaveBeenCalled();
    records["inner.invalid"] = "v=spf1 " + "exists:%{i}.example.invalid ".repeat(7) + "-all";
    expect((await service.publish(automaticInput)).status).toBe("active");
    expect(
      sqlite.prepare("SELECT graph_lookup_count_after AS cost FROM hosted_spf_revision").get().cost,
    ).toBe(10);
  });
  it.each([
    "include:%{i}.example.invalid -all",
    "redirect=%{i}.example.invalid",
    "exists:%{i}.example.invalid include:outer.invalid -all",
  ])("rejects an unbounded retained provider %s", async (terms) => {
    const records = {
      "example.invalid": "v=spf1 ip4:8.8.8.0/24 include:outer.invalid -all",
      "outer.invalid": "v=spf1 " + terms,
    };
    const publisher = exactPublisher(vi.fn().mockResolvedValue({ status: "verified" }));
    await expect(automaticService(records, publisher).publish(automaticInput)).rejects.toThrow(
      /unbounded|cycle/,
    );
    expect(publisher.applyExactValue).not.toHaveBeenCalled();
  });

  it("reconciles the published revision after read-back and rollback both fail", async () => {
    const records = {
      "example.invalid": "v=spf1 include:provider.invalid -all",
      "provider.invalid": "v=spf1 ip6:3fff:1::/48 -all",
    };
    let dns = [];
    const verified = new Set();
    const publisher = {
      async applyExactValue(input) {
        if (verified.has(input.operationId)) return { status: "already-verified" };
        if (input.expectedCurrent[0] !== dns[0]) return { status: "stale-current" };
        if (dns[0]?.includes("3fff:2:")) throw Error("rollback unavailable");
        dns = input.proposed;
        verified.add(input.operationId);
        return { status: "verified" };
      },
      readBack: vi.fn(async () => ({ status: "verified", values: dns })),
    };
    const service = automaticService(records, publisher);
    const first = await service.publish(automaticInput);
    records["example.invalid"] = first.parentSpfAfter;
    records["provider.invalid"] = "v=spf1 ip6:3fff:2::/48 -all";
    publisher.readBack.mockResolvedValueOnce({ status: "unavailable" });
    const refresh = () => refreshHostedSpf(d1(sqlite), automaticInput.tenantId, service);
    await expect(refresh()).rejects.toThrow("refresh-failed");
    expect(dns).toEqual(["v=spf1 ip6:3fff:2::/48 -all"]);
    expect((await service.load("tenant-a", "example.invalid")).activeRevisionId).toBe(
      FIRST_OPERATION,
    );
    records["provider.invalid"] = "v=spf1 ip6:3fff:3::/48 -all";
    await refresh();
    expect(await service.load("tenant-a", "example.invalid")).toMatchObject({
      status: "active",
      activeRevisionId: [...verified][1],
      txtValue: dns[0],
    });
  });

  it("checks every automatic target once in one daily refresh despite an early failure", async () => {
    const records = { "provider.invalid": "v=spf1 ip6:3fff:1::/48 -all" };
    const service = automaticService(records, {
      applyExactValue: async () => ({ status: "verified" }),
      readBack: async () => ({ status: "verified", values: [records["provider.invalid"]] }),
    });
    const domains = Array.from({ length: 21 }, (_, i) => "domain" + i + ".invalid");
    const checked = [];
    for (const policyDomain of domains) {
      sqlite
        .prepare(
          "INSERT INTO monitored_domain (tenant_id,domain,added_at,ingest_mode,report_token,is_active) VALUES ('tenant-a',?,CURRENT_TIMESTAMP,'central',?,1)",
        )
        .run(policyDomain, policyDomain);
      records[policyDomain] = "v=spf1 include:provider.invalid -all";
      const first = await service.publish({ ...automaticInput, policyDomain, operationId: ulid() });
      Object.defineProperty(records, policyDomain, {
        get() {
          checked.push(policyDomain);
          return policyDomain === domains[0] ? "invalid" : first.parentSpfAfter;
        },
      });
    }
    await expect(refreshHostedSpf(d1(sqlite), automaticInput.tenantId, service)).rejects.toThrow(
      "refresh-failed",
    );
    expect(checked.sort()).toEqual(domains.sort());
  });
  it("resumes the first automatic publication when the operator retries with a new ID", async () => {
    const records = {
      "example.invalid": "v=spf1 include:provider.invalid -all",
      "provider.invalid": "v=spf1 ip6:3fff:1::/48 -all",
    };
    let published;
    const publisher = {
      applyExactValue: vi.fn(async (input) => {
        if (!published) {
          published = input;
          return { status: "unavailable" };
        }
        if (input.operationId !== published.operationId) return { status: "conflict" };
        return { status: "verified" };
      }),
      readBack: async () => ({ status: "verified", values: published.proposed }),
    };
    const service = automaticService(records, publisher);
    await expect(service.publish(automaticInput)).rejects.toMatchObject({ code: "unavailable" });
    expect(await service.load("tenant-a", "example.invalid")).toMatchObject({
      status: "pending",
      activeRevisionId: null,
    });
    records["provider.invalid"] = "v=spf1 ip6:3fff:2::/48 -all";
    const retry = automaticService(records, publisher);
    const view = await retry.publish({ ...automaticInput, operationId: SECOND_OPERATION });
    expect(publisher.applyExactValue.mock.calls[1][0]).toEqual(published);
    expect(view).toMatchObject({
      status: "active",
      activeRevisionId: FIRST_OPERATION,
      txtValue: "v=spf1 ip6:3fff:1::/48 -all",
    });
    expect(sqlite.prepare("SELECT count(*) AS n FROM hosted_spf_revision").get().n).toBe(1);
  });

  it("resumes a published refresh after internal verification fails, even if providers drift", async () => {
    const records = {
      "example.invalid": "v=spf1 include:provider.invalid -all",
      "provider.invalid": "v=spf1 ip4:8.8.8.0/24 -all",
    };
    let dns = [];
    let published;
    const publisher = {
      applyExactValue: vi.fn(async (input) => {
        if (published) {
          if (published.operationId !== input.operationId) return { status: "conflict" };
          expect(input).toEqual(published);
          published = undefined;
          return { status: "verified" };
        }
        expect(input.expectedCurrent).toEqual(dns);
        dns = input.proposed;
        if (input.expectedCurrent.length && dns[0].includes("8.8.4.0")) {
          published = input;
          return { status: "unavailable" };
        }
        return { status: "verified" };
      }),
      readBack: vi.fn(async () => ({ status: "verified", values: dns })),
    };
    const service = automaticService(records, publisher);
    const first = await service.publish(automaticInput);
    records["example.invalid"] = first.parentSpfAfter;
    records["provider.invalid"] = "v=spf1 ip4:8.8.4.0/24 -all";
    const refresh = () => refreshHostedSpf(d1(sqlite), automaticInput.tenantId, service);
    await expect(refresh()).rejects.toThrow("refresh-failed");
    const pendingId = published.operationId;
    expect((await service.load("tenant-a", "example.invalid")).activeRevisionId).toBe(
      FIRST_OPERATION,
    );
    records["provider.invalid"] = "v=spf1 ip4:1.1.1.0/24 -all";
    await refresh();
    expect(publisher.readBack).toHaveBeenCalledTimes(2);
    expect(await service.load("tenant-a", "example.invalid")).toMatchObject({
      status: "active",
      activeRevisionId: pendingId,
      txtValue: "v=spf1 ip4:8.8.4.0/24 -all",
    });
    expect(sqlite.prepare("SELECT count(*) AS n FROM hosted_spf_revision").get().n).toBe(2);
    await refresh();
    expect((await service.load("tenant-a", "example.invalid")).txtValue).toBe(
      "v=spf1 ip4:1.1.1.0/24 -all",
    );
  });
  it.each(["rejection", "interruption"])(
    "recovers scheduled publication after %s",
    async (mode) => {
      const records = {
        "example.invalid": "v=spf1 include:provider.invalid -all",
        "provider.invalid": "v=spf1 ip4:8.8.8.0/24 -all",
      };
      let txt;
      const publisher = {
        applyExactValue: vi.fn(async (input) => {
          txt = input.proposed[0];
          return { status: "verified" };
        }),
        readBack: async () => ({ status: "verified", values: [txt] }),
      };
      const service = automaticService(records, publisher);
      const first = await service.publish(automaticInput);
      records["example.invalid"] = first.parentSpfAfter;
      records["provider.invalid"] = "v=spf1 ip4:8.8.4.0/24 -all";
      publisher.applyExactValue.mockRejectedValueOnce(new Error("binding unavailable"));
      const refresh = () => refreshHostedSpf(d1(sqlite), automaticInput.tenantId, service);
      await expect(refresh()).rejects.toThrow("refresh-failed");
      if (mode === "interruption") {
        sqlite.exec(
          "UPDATE hosted_spf_target SET failure_code=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        );
        await refresh();
        expect(publisher.applyExactValue).toHaveBeenCalledTimes(2);
        sqlite.exec("UPDATE hosted_spf_target SET updated_at='2020-01-01T00:00:00.000Z'");
      }
      await refresh();
      expect(
        await service.load(automaticInput.tenantId, automaticInput.policyDomain),
      ).toMatchObject({ status: "active", txtValue: "v=spf1 ip4:8.8.4.0/24 -all" });
    },
  );
  it("resolves providers, keeps macros in the parent and refreshes only on drift", async () => {
    let range = "8.8.8.0/24",
      parent = "v=spf1 include:provider.invalid exists:%{i}.example.invalid -all",
      txt;
    const publisher = {
      applyExactValue: vi.fn(async (input) => {
        txt = input.proposed[0];
        return { status: "verified" };
      }),
      readBack: async () => ({ status: "verified", values: [txt] }),
    };
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher,
      resolver: {
        query: async (name) => ({
          transport: "json",
          message: {
            Status: 0,
            Answer: [
              {
                type: 16,
                data:
                  name === "example.invalid"
                    ? parent
                    : name === "provider.invalid"
                      ? "v=spf1 redirect=range.invalid"
                      : "v=spf1 ip4:" + range + " -all",
              },
            ],
          },
        }),
      },
    });
    const input = {
      tenantId: "tenant-a",
      policyDomain: "example.invalid",
      actor: "operator",
      operationId: FIRST_OPERATION,
      automatic: true,
    };
    const first = await service.publish(input);
    expect(first.txtValue).toBe("v=spf1 ip4:8.8.8.0/24 -all");
    expect(first.parentSpfAfter).toBe(
      "v=spf1 include:" + first.targetName + " exists:%{i}.example.invalid -all",
    );
    expect(first.lookupCountAfter).toBeNull();
    parent = first.parentSpfAfter;
    await refreshHostedSpf(d1(sqlite), input.tenantId, service);
    expect(publisher.applyExactValue).toHaveBeenCalledTimes(1);
    range = "8.8.4.0/24";
    expect((await service.publish({ ...input, operationId: SECOND_OPERATION })).txtValue).toBe(
      "v=spf1 ip4:8.8.4.0/24 -all",
    );
    range = "8.8.8.0/24";
    publisher.readBack = vi
      .fn()
      .mockResolvedValueOnce({ status: "unavailable" })
      .mockImplementation(async () => ({ status: "verified", values: [txt] }));
    await expect(refreshHostedSpf(d1(sqlite), input.tenantId, service)).rejects.toThrow(
      "refresh-failed",
    );
    expect(txt).toBe("v=spf1 ip4:8.8.4.0/24 -all");
    range = "bad";
    await expect(service.publish({ ...input, operationId: FIRST_OPERATION })).rejects.toThrow();
    expect((await service.load(input.tenantId, input.policyDomain)).activeRevisionId).toBe(
      SECOND_OPERATION,
    );
  });
  it("replays an activated matching operation without republishing or changing its projection", async () => {
    const applyExactValue = vi
      .fn()
      .mockResolvedValueOnce({ status: "verified" })
      .mockResolvedValueOnce({ status: "conflict" });
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: exactPublisher(applyExactValue),
    });

    const first = await service.publish(publishInput(FIRST_OPERATION));
    const beforeReplay = sqlite
      .prepare(
        `SELECT desired_revision_id, active_revision_id, status, failure_code, last_verified_at
           FROM hosted_spf_target`,
      )
      .get();
    const retry = await service.publish(publishInput(FIRST_OPERATION));

    expect(first.status).toBe("active");
    expect(retry.activeRevisionId).toBe(FIRST_OPERATION);
    expect(first.targetName).toMatch(/^h-[0-9a-f]{24}\._spf\.reports\.example\.invalid$/u);
    expect(applyExactValue).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        operationId: FIRST_OPERATION,
        tenantId: "tenant-a",
        name: first.targetName,
        type: "TXT",
        expectedCurrent: [],
        proposed: ["v=spf1 ip4:8.8.8.0/24 -all"],
      }),
    );
    expect(applyExactValue).toHaveBeenCalledTimes(1);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM hosted_spf_revision").get().count).toBe(1);
    expect(
      sqlite
        .prepare(
          `SELECT desired_revision_id, active_revision_id, status, failure_code, last_verified_at
             FROM hosted_spf_target`,
        )
        .get(),
    ).toEqual(beforeReplay);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM hosted_spf_change").get().count).toBe(2);
  });

  it("allocates a server-random opaque target once and reuses the durable target", async () => {
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: exactPublisher(vi.fn().mockResolvedValue({ status: "verified" })),
    });

    const first = await service.publish(publishInput(FIRST_OPERATION));
    const deterministicTarget = `h-${createHash("sha256")
      .update("tenant-a\u0000example.invalid")
      .digest("hex")
      .slice(0, 24)}._spf.reports.example.invalid`;
    const replay = await service.publish(publishInput(FIRST_OPERATION));

    expect(first.targetName).toMatch(/^h-[0-9a-f]{24}\._spf\.reports\.example\.invalid$/u);
    expect(first.targetName).not.toBe(deterministicTarget);
    expect(replay.targetName).toBe(first.targetName);
    expect(
      sqlite.prepare("SELECT target_id FROM hosted_spf_target WHERE tenant_id = 'tenant-a'").get(),
    ).toEqual({ target_id: first.targetName });
  });

  it("durably reserves the random target before fallible proposal validation", async () => {
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: exactPublisher(vi.fn().mockResolvedValue({ status: "verified" })),
    });

    await expect(
      service.publish(publishInput(FIRST_OPERATION, ["8.8.8.0/24"], { graphNodes: [] })),
    ).rejects.toThrow();
    const reserved = sqlite
      .prepare("SELECT target_id FROM hosted_spf_target WHERE tenant_id = 'tenant-a'")
      .get();

    expect(reserved?.target_id).toMatch(/^h-[0-9a-f]{24}\._spf\.reports\.example\.invalid$/u);
    await expect(service.publish(publishInput(FIRST_OPERATION))).resolves.toMatchObject({
      targetName: reserved?.target_id,
      status: "active",
    });
  });

  it("preserves the active revision when exact-current publication rejects stale state", async () => {
    const applyExactValue = vi
      .fn()
      .mockResolvedValueOnce({ status: "verified" })
      .mockResolvedValueOnce({ status: "stale-current" });
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: exactPublisher(applyExactValue),
    });
    await service.publish(publishInput(FIRST_OPERATION));

    await expect(
      service.publish(publishInput(SECOND_OPERATION, ["1.1.1.0/24"])),
    ).rejects.toMatchObject({ code: "stale-current" });

    const view = await service.load("tenant-a", "example.invalid");
    expect(view).toMatchObject({
      status: "failed",
      failureCode: "stale-current",
      activeRevisionId: FIRST_OPERATION,
      txtValue: "v=spf1 ip4:8.8.8.0/24 -all",
    });
    expect(applyExactValue).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedCurrent: ["v=spf1 ip4:8.8.8.0/24 -all"] }),
    );
  });

  it("projects packed and lookup evidence from the active revision during a pending update", async () => {
    let current = [];
    const applyExactValue = vi
      .fn()
      .mockImplementationOnce(async ({ proposed }) => {
        current = [...proposed];
        return { status: "verified" };
      })
      .mockResolvedValueOnce({ status: "unavailable" });
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: {
        applyExactValue,
        readBack: vi.fn(async () => ({ status: "verified", values: current })),
      },
    });

    const first = await service.publish(publishInput(FIRST_OPERATION));
    await expect(
      service.publish(publishInput(SECOND_OPERATION, ["1.1.1.0/24", "2.2.2.0/24"])),
    ).rejects.toMatchObject({ code: "unavailable" });

    await expect(service.load("tenant-a", "example.invalid")).resolves.toMatchObject({
      status: "pending",
      activeRevisionId: FIRST_OPERATION,
      sourceCount: 1,
      packedLength: new TextEncoder().encode(first.txtValue ?? "").byteLength,
      lookupCountBefore: 0,
      lookupCountAfter: 1,
      voidLookupCount: 0,
      pendingAgeSeconds: expect.any(Number),
    });
  });

  it("proposes one customer parent include and activates an approved-source update", async () => {
    let current = [];
    const applyExactValue = vi.fn(async ({ proposed }) => {
      current = [...proposed];
      return { status: "verified" };
    });
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: {
        applyExactValue,
        readBack: vi.fn(async () => ({ status: "verified", values: current })),
      },
    });
    const parent = "v=spf1 include:sender.example.invalid ~all";
    const graphNodes = [
      { domain: "example.invalid", records: [parent] },
      { domain: "sender.example.invalid", records: ["v=spf1 -all"] },
    ];

    const first = await service.publish(
      publishInput(FIRST_OPERATION, ["8.8.8.0/24"], { parentSpfRecords: [parent], graphNodes }),
    );
    const adoptedParent = first.parentSpfAfter;
    if (adoptedParent === null) throw new Error("hosted SPF adoption proposal is required");
    const updated = await service.publish(
      publishInput(SECOND_OPERATION, ["1.1.1.0/24"], {
        parentSpfRecords: [adoptedParent],
        graphNodes: [
          { domain: "example.invalid", records: [adoptedParent] },
          { domain: "sender.example.invalid", records: ["v=spf1 -all"] },
          { domain: first.targetName, records: ["v=spf1 ip4:8.8.8.0/24 -all"] },
        ],
      }),
    );
    const replay = await service.publish(
      publishInput(SECOND_OPERATION, ["1.1.1.0/24"], {
        parentSpfRecords: [adoptedParent],
        graphNodes: [
          { domain: "example.invalid", records: [adoptedParent] },
          { domain: "sender.example.invalid", records: ["v=spf1 -all"] },
          { domain: first.targetName, records: ["v=spf1 ip4:1.1.1.0/24 -all"] },
        ],
      }),
    );

    expect(first.parentSpfAfter).toBe(
      `v=spf1 include:sender.example.invalid include:${first.targetName} ~all`,
    );
    expect(updated).toMatchObject({
      status: "active",
      activeRevisionId: SECOND_OPERATION,
      targetName: first.targetName,
      txtValue: "v=spf1 ip4:1.1.1.0/24 -all",
    });
    expect(replay).toMatchObject({
      status: "active",
      activeRevisionId: SECOND_OPERATION,
      txtValue: "v=spf1 ip4:1.1.1.0/24 -all",
    });
    expect(applyExactValue).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        expectedCurrent: ["v=spf1 ip4:8.8.8.0/24 -all"],
        proposed: ["v=spf1 ip4:1.1.1.0/24 -all"],
      }),
    );
    expect(applyExactValue).toHaveBeenCalledTimes(2);
  });

  it("keeps the verified record active and the desired update retryable when publication is unavailable", async () => {
    let current = [];
    const applyExactValue = vi
      .fn()
      .mockImplementationOnce(async ({ proposed }) => {
        current = [...proposed];
        return { status: "verified" };
      })
      .mockResolvedValueOnce({ status: "unavailable" })
      .mockImplementationOnce(async ({ proposed }) => {
        current = [...proposed];
        return { status: "verified" };
      });
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: {
        applyExactValue,
        readBack: vi.fn(async () => ({ status: "verified", values: current })),
      },
    });
    await service.publish(publishInput(FIRST_OPERATION));

    await expect(
      service.publish(publishInput(SECOND_OPERATION, ["1.1.1.0/24"])),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(service.load("tenant-a", "example.invalid")).resolves.toMatchObject({
      status: "pending",
      failureCode: "unavailable",
      activeRevisionId: FIRST_OPERATION,
      txtValue: "v=spf1 ip4:8.8.8.0/24 -all",
    });

    await expect(
      service.publish(publishInput(SECOND_OPERATION, ["1.1.1.0/24"])),
    ).resolves.toMatchObject({
      status: "active",
      activeRevisionId: SECOND_OPERATION,
      txtValue: "v=spf1 ip4:1.1.1.0/24 -all",
    });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM hosted_spf_revision").get().count).toBe(2);
  });

  it("does not activate when the post-apply DNS read-back is not exact", async () => {
    const applyExactValue = vi.fn().mockResolvedValue({ status: "verified" });
    const readBack = vi
      .fn()
      .mockResolvedValue({ status: "verified", values: ["v=spf1 ip4:1.1.1.0/24 -all"] });
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: { applyExactValue, readBack },
    });

    await expect(service.publish(publishInput(FIRST_OPERATION))).rejects.toMatchObject({
      code: "read-back-mismatch",
    });

    await expect(service.load("tenant-a", "example.invalid")).resolves.toMatchObject({
      status: "failed",
      failureCode: "read-back-mismatch",
      activeRevisionId: null,
      lookupCountBefore: null,
      lookupCountAfter: null,
      voidLookupCount: null,
      sourceCount: null,
      packedLength: null,
    });
    expect(readBack).toHaveBeenCalledOnce();
  });

  it("rejects conflicting reuse before a second DNS publication", async () => {
    const applyExactValue = vi.fn().mockResolvedValue({ status: "verified" });
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: exactPublisher(applyExactValue),
    });
    await service.publish(publishInput(FIRST_OPERATION));

    await expect(service.publish(publishInput(FIRST_OPERATION, ["1.1.1.0/24"]))).rejects.toEqual(
      new HostedSpfPublicationError("conflicting-operation-reuse"),
    );
    expect(applyExactValue).toHaveBeenCalledTimes(1);
  });

  it("refuses to reuse a persisted target outside the configured reporting zone", async () => {
    const firstPublisher = vi.fn().mockResolvedValue({ status: "verified" });
    await createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: exactPublisher(firstPublisher),
    }).publish(publishInput(FIRST_OPERATION));
    const movedPublisher = vi.fn();
    const movedService = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "other.example.invalid",
      publisher: { applyExactValue: movedPublisher },
    });

    await expect(movedService.publish(publishInput(SECOND_OPERATION))).rejects.toMatchObject({
      code: "target-boundary",
    });
    expect(movedPublisher).not.toHaveBeenCalled();
  });

  it("stages the active record for a fixed 30-day portability window", async () => {
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: exactPublisher(vi.fn().mockResolvedValue({ status: "verified" })),
    });
    await service.publish(publishInput(FIRST_OPERATION));

    await expect(
      service.stageExit(
        "tenant-a",
        "example.invalid",
        "operator@example.invalid",
        new Date("2026-08-26T00:00:00.000Z"),
      ),
    ).resolves.toEqual({
      portableRecord: "v=spf1 ip4:8.8.8.0/24 -all",
      cleanupAfter: "2026-09-25T00:00:00.000Z",
    });
    expect(
      sqlite
        .prepare("SELECT action, outcome, actor FROM hosted_spf_change WHERE action = 'freeze'")
        .get(),
    ).toEqual({ action: "freeze", outcome: "accepted", actor: "operator@example.invalid" });
    expect(
      sqlite.prepare("SELECT status FROM hosted_spf_target WHERE tenant_id = 'tenant-a'").get(),
    ).toEqual({ status: "active" });

    await expect(service.publish(publishInput(SECOND_OPERATION, ["1.1.1.0/24"]))).rejects.toThrow(
      /exiting/u,
    );
  });

  it("previews automatic publication without mutating revisions or DNS, and rejects stale confirmation", async () => {
    const records = {
      "example.invalid": "v=spf1 include:provider.invalid -all",
      "provider.invalid": "v=spf1 ip4:8.8.8.0/24 -all",
    };
    const applyExactValue = vi.fn().mockResolvedValue({ status: "verified" });
    const service = automaticService(records, {
      applyExactValue,
      readBack: vi.fn().mockResolvedValue({
        status: "verified",
        values: ["v=spf1 ip4:1.1.1.0/24 -all"],
      }),
    });

    const preview = await service.preview({
      tenantId: "tenant-a",
      policyDomain: "example.invalid",
      automatic: true,
    });

    expect(preview).toMatchObject({
      policyDomain: "example.invalid",
      txtValue: "v=spf1 ip4:8.8.8.0/24 -all",
      parentSpfBefore: "v=spf1 include:provider.invalid -all",
      parentSpfAfter: `v=spf1 include:${preview.targetName} -all`,
      sourceCount: 1,
      ttl: 300,
      lookupCountBefore: 0,
      lookupCountAfter: 1,
      voidLookupCount: 0,
    });
    expect(typeof preview.proposalDigest).toBe("string");
    expect(applyExactValue).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM hosted_spf_revision").get().count).toBe(0);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM hosted_spf_change").get().count).toBe(0);
    expect(await service.load("tenant-a", "example.invalid")).toBeNull();

    records["provider.invalid"] = "v=spf1 ip4:1.1.1.0/24 -all";
    await expect(
      service.publish({
        ...automaticInput,
        expectedProposalDigest: preview.proposalDigest,
      }),
    ).rejects.toMatchObject({ code: "preview-stale" });
    expect(applyExactValue).not.toHaveBeenCalled();

    const freshPreview = await service.preview({
      tenantId: "tenant-a",
      policyDomain: "example.invalid",
      automatic: true,
    });
    expect(freshPreview.targetName).toBe(preview.targetName);
    const published = await service.publish({
      ...automaticInput,
      expectedProposalDigest: freshPreview.proposalDigest,
    });
    expect(published).toMatchObject({
      status: "active",
      targetName: preview.targetName,
      txtValue: "v=spf1 ip4:1.1.1.0/24 -all",
    });
  });

  it("projects staged exit details when loading a configured target", async () => {
    const service = createD1HostedSpfService({
      database: d1(sqlite),
      reportingDomain: "reports.example.invalid",
      publisher: exactPublisher(vi.fn().mockResolvedValue({ status: "verified" })),
    });
    await service.publish(publishInput(FIRST_OPERATION));
    await service.stageExit(
      "tenant-a",
      "example.invalid",
      "operator@example.invalid",
      new Date("2026-08-26T00:00:00.000Z"),
    );

    const view = await service.load("tenant-a", "example.invalid");
    expect(view?.stagedExit).toMatchObject({
      portableRecord: "v=spf1 ip4:8.8.8.0/24 -all",
      cleanupAfter: "2026-09-25T00:00:00.000Z",
    });
  });
});

function publishInput(operationId, sourceCidrs = ["8.8.8.0/24"], overrides = {}) {
  return {
    tenantId: "tenant-a",
    policyDomain: "example.invalid",
    operationId,
    sourceCidrs,
    parentSpfRecords: ["v=spf1 -all"],
    graphNodes: [{ domain: "example.invalid", records: ["v=spf1 -all"] }],
    actor: "operator@example.invalid",
    ...overrides,
  };
}

function exactPublisher(applyExactValue) {
  return {
    applyExactValue,
    readBack: vi.fn().mockResolvedValue({
      status: "verified",
      values: ["v=spf1 ip4:8.8.8.0/24 -all"],
    }),
  };
}

function d1(sqlite) {
  return {
    prepare(sql) {
      return statement(sqlite, sql, []);
    },
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const item of statements) results.push(await item.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function statement(sqlite, sql, params) {
  return {
    bind(...next) {
      return statement(sqlite, sql, next);
    },
    async all() {
      return { results: sqlite.prepare(sql).all(...params) };
    },
    async first() {
      return sqlite.prepare(sql).get(...params) ?? null;
    },
    async run() {
      const result = sqlite.prepare(sql).run(...params);
      return { success: true, meta: { changes: result.changes } };
    },
  };
}
