import { describe, expect, it, vi } from "vitest";

import {
  createD1RegistrationPersistence,
  createD1RegistrationStore,
} from "../../src/api/modules/registration";
import type { RegistrationState } from "../../src/domains/rdap";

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
            ],
          }),
          first: async () => null,
          run: async () => ({}),
        };
      },
    };

    await expect(createD1RegistrationStore(database).list("tenant-a")).resolves.toMatchObject([
      { domain: "example.invalid", noObservedMail: true },
    ]);
    expect(query).toMatch(/SELECT\s+domain\.tenant_id,\s+domain\.domain/u);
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
    const store = createD1RegistrationPersistence({ prepare });

    await expect(
      store.save("tenant-a", "example.invalid", state(), "2026-08-24T00:00:00.000Z"),
    ).resolves.toEqual(["initial-observation"]);

    expect(statements).toHaveLength(2);
    expect(statements[0]?.values).toEqual(["tenant-a", "example.invalid"]);
    expect(statements[1]?.values.slice(0, 3)).toEqual([
      "tenant-a",
      "example.invalid",
      "2026-08-24T00:00:00.000Z",
    ]);
    expect(statements[1]?.sql).toContain("ON CONFLICT (tenant_id, domain)");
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

    const changed = await createD1RegistrationPersistence({ prepare }).save(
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
