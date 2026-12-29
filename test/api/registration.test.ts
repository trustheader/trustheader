import { describe, expect, it, vi } from "vitest";
import {
  buildPublicSuffixIndex,
  decodePublicSuffixIndex,
} from "../../src/assessment/checks/dmarc/public-suffix";

import {
  createD1RegistrationPersistence,
  createD1RegistrationStore,
  refreshRegistrationDomain,
} from "../../src/api/modules/registration";
import {
  createRdapClient,
  RdapNoServicePublishedError,
  type RegistrationState,
} from "../../src/domains/rdap";

describe("registration persistence", () => {
  it.each([400, 404, 429, 503])(
    "persists real client HTTP %i under the monitored identity",
    async (status) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              services: [[[""], ["https://registry.example.invalid/"]]],
            }),
          ),
        )
        .mockImplementation(async () => new Response("private upstream", { status }));
      const client = createRdapClient({
        fetch: fetcher,
        sleep: async () => undefined,
        loadPublicSuffixIndex: async () =>
          decodePublicSuffixIndex(buildPublicSuffixIndex("invalid\n")),
      });
      const registration = {
        save: vi.fn(async () => []),
        recordOutcome: vi.fn(async () => undefined),
      };
      const outcome =
        status === 400 ? "permanent-failure" : status === 404 ? "not-found" : "unavailable";
      await expect(
        refreshRegistrationDomain({
          tenantId: "tenant-a",
          domain: "mail.example.invalid",
          registration,
          lookup: (domain) => client.lookup(domain),
          now: () => new Date("2026-10-11T00:00:00Z"),
        }),
      ).resolves.toBe(outcome);
      expect(registration.recordOutcome).toHaveBeenCalledWith(
        "tenant-a",
        "mail.example.invalid",
        outcome,
        "2026-10-11T00:00:00.000Z",
      );
      expect(fetcher.mock.calls[1]?.[0]).toBe(
        "https://registry.example.invalid/domain/example.invalid",
      );
      expect(registration.save).not.toHaveBeenCalled();
    },
  );

  it("saves parent registration data against the original tenant and monitored subdomain", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            services: [[[""], ["https://registry.example.invalid/"]]],
          }),
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ objectClassName: "domain" })));
    const client = createRdapClient({
      fetch: fetcher,
      loadPublicSuffixIndex: async () =>
        decodePublicSuffixIndex(buildPublicSuffixIndex("invalid\n")),
    });
    const registration = {
      save: vi.fn(async () => []),
      recordOutcome: vi.fn(async () => undefined),
    };
    await refreshRegistrationDomain({
      tenantId: "tenant-a",
      domain: "mail.example.invalid",
      registration,
      lookup: (domain) => client.lookup(domain),
    });
    expect(registration.save).toHaveBeenCalledWith(
      "tenant-a",
      "mail.example.invalid",
      expect.objectContaining({
        rdapUrl: "https://registry.example.invalid/domain/example.invalid",
      }),
      expect.any(String),
    );
  });
  it("projects the tenant discriminator required by the isolated portfolio decoder", async () => {
    let query = "";
    const database = {
      prepare(sql: string) {
        query = sql;
        return {
          bind() {
            return this;
          },
          all: async () => ({
            results: [
              {
                tenant_id: "tenant-a",
                domain: "mail.example.invalid",
                rdap_url: "https://registry.example.invalid/domain/example.invalid",
                observed_at: null,
                expires_at: null,
                lock_codes_json: null,
                nameservers_json: null,
                registrant_handle: null,
                delegation_signed: null,
                changed_fields_json: null,
                observed_mail: 0,
              },
              {
                tenant_id: "tenant-a",
                domain: "unavailable.example.invalid",
                observed_at: "2026-08-27T00:00:00.000Z",
                expires_at: null,
                lock_codes_json: null,
                nameservers_json: null,
                registrant_handle: null,
                delegation_signed: null,
                changed_fields_json: null,
                refresh_outcome: "unavailable",
                refresh_outcome_at: "2026-08-28T00:00:00.000Z",
                observed_mail: 0,
              },
            ],
          }),
          first: async () => null,
          run: async () => ({}),
        };
      },
    };

    await expect(createD1RegistrationStore(database).list("tenant-a")).resolves.toMatchObject([
      {
        domain: "mail.example.invalid",
        registrationDomain: "example.invalid",
        noObservedMail: true,
        refreshOutcome: "not-yet-observed",
      },
      {
        domain: "unavailable.example.invalid",
        refreshOutcome: "unavailable",
        refreshOutcomeAt: "2026-08-28T00:00:00.000Z",
      },
    ]);
    expect(query).toMatch(/SELECT\s+domain\.tenant_id,\s+domain\.domain/u);
  });

  it("records observed, unavailable and missing service outcomes per domain", async () => {
    const registration = {
      save: vi.fn(async () => []),
      recordOutcome: vi.fn(async () => undefined),
    };
    const input = {
      tenantId: "tenant-a",
      domain: "observed.example.invalid",
      registration,
      now: () => new Date("2026-08-28T00:00:00.000Z"),
    };
    await expect(
      refreshRegistrationDomain({ ...input, lookup: async () => state() }),
    ).resolves.toBe("observed");
    expect(registration.save).toHaveBeenCalledWith(
      input.tenantId,
      input.domain,
      state(),
      input.now().toISOString(),
    );
    for (const [error, outcome] of [
      [new Error("RDAP unavailable"), "unavailable"],
      [new RdapNoServicePublishedError("invalid"), "no-rdap-service"],
    ] as const) {
      await expect(
        refreshRegistrationDomain({
          ...input,
          lookup: async () => {
            throw error;
          },
        }),
      ).resolves.toBe(outcome);
      expect(registration.recordOutcome).toHaveBeenLastCalledWith(
        input.tenantId,
        input.domain,
        outcome,
        input.now().toISOString(),
      );
    }
    expect(registration.save).toHaveBeenCalledTimes(1);
    expect(registration.recordOutcome).toHaveBeenCalledTimes(2);
  });

  it("reads and writes only within the supplied tenant and records the initial observation", async () => {
    const statements: { sql: string; values: unknown[] }[] = [];
    const prepare = vi.fn((sql: string) => {
      const statement = {
        sql,
        values: [] as unknown[],
        bind(...values: unknown[]) {
          statement.values = values;
          statements.push(statement);
          return statement;
        },
        first: vi.fn(() => Promise.resolve(null)),
        all: vi.fn(() => Promise.resolve({ results: [] })),
        run: vi.fn(() => Promise.resolve({})),
      };
      return statement;
    });
    const store = createD1RegistrationPersistence({
      prepare,
      batch: async (batch) => Promise.all(batch.map((statement) => statement.run())),
    });

    await expect(
      store.save("tenant-a", "example.invalid", state(), "2026-08-24T00:00:00.000Z"),
    ).resolves.toEqual(["initial-observation"]);

    expect(statements).toHaveLength(3);
    expect(statements[0]?.values).toEqual(["tenant-a", "example.invalid"]);
    expect(statements[1]?.values.slice(0, 3)).toEqual([
      "tenant-a",
      "example.invalid",
      "2026-08-24T00:00:00.000Z",
    ]);
    expect(statements[1]?.sql).toContain("ON CONFLICT (tenant_id, domain)");
    expect(statements[2]?.sql).toContain("DELETE FROM registration_refresh_outcome");
  });

  it("records each registration field that changed since the prior observation", async () => {
    const statements: { sql: string; values: unknown[] }[] = [];
    const previous = {
      expires_at: "2030-01-01T00:00:00.000Z",
      lock_codes_json: '["client transfer prohibited"]',
      nameservers_json: '["ns1.example.invalid"]',
      registrant_handle: "opaque-handle",
      delegation_signed: 1,
    };
    const prepare = vi.fn((sql: string) => {
      const statement = {
        sql,
        values: [] as unknown[],
        bind(...values: unknown[]) {
          statement.values = values;
          statements.push(statement);
          return statement;
        },
        first: vi.fn(() => Promise.resolve(previous)),
        all: vi.fn(() => Promise.resolve({ results: [] })),
        run: vi.fn(() => Promise.resolve({})),
      };
      return statement;
    });

    const changed = await createD1RegistrationPersistence({
      prepare,
      batch: async (batch) => Promise.all(batch.map((statement) => statement.run())),
    }).save(
      "tenant-a",
      "example.invalid",
      {
        ...state(),
        expiryAt: "2031-01-01T00:00:00.000Z",
        lockCodes: ["server transfer prohibited"],
        nameservers: ["ns2.example.invalid"],
        registrantHandle: "new-opaque-handle",
        delegationSigned: false,
      },
      "2026-08-26T12:00:00.000Z",
    );

    expect(changed).toEqual([
      "expires-at",
      "lock-codes",
      "nameservers",
      "registrant-handle",
      "delegation-signed",
    ]);
    expect(statements[1]?.values.at(-1)).toBe(
      '["expires-at","lock-codes","nameservers","registrant-handle","delegation-signed"]',
    );
  });

  it("refuses to persist registration state without atomic batch support", async () => {
    const run = vi.fn(() => Promise.resolve({}));
    const prepare = vi.fn(() => {
      const statement = {
        bind() {
          return statement;
        },
        first: vi.fn(() => Promise.resolve(null)),
        all: vi.fn(() => Promise.resolve({ results: [] })),
        run,
      };
      return statement;
    });

    await expect(
      createD1RegistrationPersistence({ prepare }).save(
        "tenant-a",
        "example.invalid",
        state(),
        "2026-08-28T00:00:00.000Z",
      ),
    ).rejects.toThrow("requires atomic D1 batch support");
    expect(run).not.toHaveBeenCalled();
  });
});

function state(): RegistrationState {
  return {
    expiryAt: "2030-01-01T00:00:00.000Z",
    lockCodes: ["client transfer prohibited"],
    nameservers: ["ns1.example.invalid"],
    registrantHandle: "opaque-handle",
    delegationSigned: true,
    rdapUrl: "https://registry.example.invalid/domain/example.invalid",
  };
}
