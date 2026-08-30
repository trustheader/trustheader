import { describe, expect, it, vi } from "vitest";

import { createAuditRecorder, createD1AuditStore } from "../../src/audit/recorder";

describe("append-only audit recorder", () => {
  it("fails loudly when root has not supplied durable audit storage", async () => {
    await expect(
      createAuditRecorder({ tenantId: "tenant-a" }).record({
        actor: "operator-key",
        method: "POST",
        routePath: "/api/v1/domains",
        pathParams: {},
        outcome: 201,
        at: "2026-08-24T22:00:00.000Z",
      }),
    ).rejects.toThrow("audit recorder is not configured");
  });

  it("attributes the frozen route event to its tenant and only inserts", async () => {
    const writer = { append: vi.fn(async () => undefined) };
    const recorder = createAuditRecorder({ tenantId: "tenant-a", audit: writer });
    const event = {
      actor: "operator-key",
      method: "PATCH",
      routePath: "/api/v1/domains/:domain",
      pathParams: { domain: "example.invalid" },
      outcome: 200,
      at: "2026-08-24T22:00:00.000Z",
    };

    await recorder.record(event);

    expect(writer.append).toHaveBeenCalledWith("tenant-a", event);
  });

  it("accepts the non-GET methods the frozen root seam sends to the recorder", async () => {
    const writer = { append: vi.fn(async () => undefined) };
    await createAuditRecorder({ tenantId: "tenant-a", audit: writer }).record({
      actor: "operator-key",
      method: "OPTIONS",
      routePath: "/api/v1/domains",
      pathParams: {},
      outcome: 405,
      at: "2026-08-24T22:00:00.000Z",
    });

    expect(writer.append).toHaveBeenCalledOnce();
  });

  it("binds tenant first and exposes no update or delete operation", async () => {
    const captures: { sql: string; values: unknown[] }[] = [];
    const database = {
      prepare(sql: string) {
        return {
          bind(...values: unknown[]) {
            captures.push({ sql, values });
            return this;
          },
          run: async () => ({}),
          first: async () => null,
          all: async () => ({ results: [] }),
        };
      },
    };
    const store = createD1AuditStore(database);

    await store.append("tenant-a", {
      actor: "operator-key",
      method: "DELETE",
      routePath: "/api/v1/domains/:domain",
      pathParams: { domain: "example.invalid" },
      outcome: 204,
      at: "2026-08-24T22:00:00.000Z",
    });

    expect(captures).toHaveLength(1);
    expect(captures[0]?.sql).toMatch(/^\s*INSERT INTO audit_event/u);
    expect(captures[0]?.values.slice(0, 4)).toEqual([
      "tenant-a",
      "operator-key",
      "DELETE",
      "/api/v1/domains/:domain",
    ]);
    expect("update" in store).toBe(false);
    expect("delete" in store).toBe(false);
  });

  it.each(["/integrations/slack", "/integrations/teams"] as const)(
    "admits the frozen chat callback route %s through the runtime validator",
    async (routePath) => {
      const run = vi.fn(async () => ({}));
      const database = {
        prepare() {
          return {
            bind() {
              return this;
            },
            run,
            first: async () => null,
            all: async () => ({ results: [] }),
          };
        },
      };

      await createD1AuditStore(database).append("tenant-a", {
        actor: "chat:slack:installation-synthetic:user-synthetic",
        method: "POST",
        routePath,
        pathParams: { reason: "authorized-action" },
        outcome: 202,
        at: "2026-08-24T22:00:00.000Z",
      });

      expect(run).toHaveBeenCalledOnce();
    },
  );

  it("rejects an integration route outside the frozen callback pair", async () => {
    const run = vi.fn(async () => ({}));
    const database = {
      prepare() {
        return {
          bind() {
            return this;
          },
          run,
          first: async () => null,
          all: async () => ({ results: [] }),
        };
      },
    };

    await expect(
      createD1AuditStore(database).append("tenant-a", {
        actor: "chat-security:unauthenticated",
        method: "POST",
        routePath: "/integrations/other",
        pathParams: { reason: "invalid-request" },
        outcome: 400,
        at: "2026-08-24T22:00:00.000Z",
      }),
    ).rejects.toThrow("audit route path is invalid");
    expect(run).not.toHaveBeenCalled();
  });

  it("fails closed if a list query returns a foreign tenant row", async () => {
    const database = {
      prepare() {
        return {
          bind() {
            return this;
          },
          run: async () => ({}),
          first: async () => null,
          all: async () => ({
            results: [
              {
                id: 1,
                tenant_id: "tenant-b",
                actor_key: "foreign-actor",
                method: "POST",
                route_path: "/api/v1/domains",
                path_params_json: "{}",
                outcome: 201,
                occurred_at: "2026-08-24T22:00:00.000Z",
              },
            ],
          }),
        };
      },
    };

    await expect(
      createD1AuditStore(database).list("tenant-a", {
        actor: null,
        method: null,
        routePath: null,
        outcome: null,
        cursor: null,
        limit: 50,
      }),
    ).rejects.toThrow("audit row crossed tenant boundary");
  });
});
