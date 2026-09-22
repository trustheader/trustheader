import { describe, expect, it, vi } from "vitest";

import {
  createD1RegistrationPersistence,
  createD1RegistrationStore,
  recordRegistrationRefreshSkipped,
  refreshRegistrationPortfolio,
} from "../../src/api/modules/registration";
import { RdapNoServicePublishedError, type RegistrationState } from "../../src/domains/rdap";

describe("registration persistence", () => {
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
                domain: "example.invalid",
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
        domain: "example.invalid",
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

  it("keeps full coverage, a provider failure, and truncation distinct", async () => {
    const saved: string[] = [];
    const outcomes: { domain: string; outcome: string }[] = [];
    const store = {
      domains: {
        list: async () => [
          {
            tenant_id: "tenant-a",
            domain: "observed.example.invalid",
            added_at: "2026-08-28T00:00:00.000Z",
            ingest_mode: "central",
            report_token: "synthetic-token",
            is_active: 1 as const,
          },
          {
            tenant_id: "tenant-a",
            domain: "unavailable.example.invalid",
            added_at: "2026-08-28T00:00:00.000Z",
            ingest_mode: "central",
            report_token: "synthetic-token",
            is_active: 1 as const,
          },
        ],
      },
      registration: {
        save: async (_tenantId: string, domain: string) => {
          saved.push(domain);
          return [];
        },
        recordOutcome: async (
          _tenantId: string,
          domain: string,
          outcome: "unavailable" | "skipped",
        ) => {
          outcomes.push({ domain, outcome });
        },
      },
    };

    await expect(
      refreshRegistrationPortfolio({
        tenantId: "tenant-a",
        store,
        lookup: async () => state(),
        now: () => new Date("2026-08-28T00:00:00.000Z"),
      }),
    ).resolves.toEqual({
      refreshed: 2,
      unavailable: 0,
      unavailableDomains: [],
      noRdapService: 0,
      noRdapServiceDomains: [],
    });

    await expect(
      refreshRegistrationPortfolio({
        tenantId: "tenant-a",
        store,
        lookup: async (domain) => {
          if (domain === "unavailable.example.invalid") throw new Error("RDAP unavailable");
          return state();
        },
        now: () => new Date("2026-08-28T00:00:00.000Z"),
      }),
    ).resolves.toEqual({
      refreshed: 1,
      unavailable: 1,
      unavailableDomains: ["unavailable.example.invalid"],
      noRdapService: 0,
      noRdapServiceDomains: [],
    });

    await expect(
      refreshRegistrationPortfolio({
        tenantId: "tenant-a",
        store,
        lookup: async (domain) => {
          if (domain === "unavailable.example.invalid") {
            throw new RdapNoServicePublishedError("invalid");
          }
          return state();
        },
        now: () => new Date("2026-08-28T00:00:00.000Z"),
      }),
    ).resolves.toEqual({
      refreshed: 1,
      unavailable: 0,
      unavailableDomains: [],
      noRdapService: 1,
      noRdapServiceDomains: ["unavailable.example.invalid"],
    });

    await recordRegistrationRefreshSkipped({
      tenantId: "tenant-a",
      domain: "skipped.example.invalid",
      registration: store.registration,
      now: () => new Date("2026-08-28T00:00:00.000Z"),
    });

    expect(saved).toEqual([
      "observed.example.invalid",
      "unavailable.example.invalid",
      "observed.example.invalid",
      "observed.example.invalid",
    ]);
    expect(outcomes).toEqual([
      { domain: "unavailable.example.invalid", outcome: "unavailable" },
      { domain: "unavailable.example.invalid", outcome: "no-rdap-service" },
      { domain: "skipped.example.invalid", outcome: "skipped" },
    ]);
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
