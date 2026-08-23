import { describe, expect, it, vi } from "vitest";

import { runScheduledExportWork } from "../../src/workers/processor";

describe("scheduled export processor mount", () => {
  it("runs against the processor database and returns an empty tenant result", async () => {
    const prepare = vi.fn(() => {
      const statement = {
        bind() {
          return statement;
        },
        all() {
          return Promise.resolve({ results: [] });
        },
        first() {
          return Promise.resolve(null);
        },
        run() {
          return Promise.resolve({});
        },
      };
      return statement;
    });

    await expect(
      runScheduledExportWork({
        DB: { prepare },
        ARCHIVE: {},
        EMAIL: { send: vi.fn() },
        NOTIFICATION_FROM_ADDRESS: "alerts@example.invalid",
        REPORTING_DOMAIN: "example.invalid",
        APPLICATION_BASE_URL: "https://dashboard.example.invalid",
        ALERT_CHANNEL_APPROVED_HOSTS: "[]",
      } as unknown as Cloudflare.ProcessorEnv),
    ).resolves.toEqual({ tenants: 0, results: {}, failures: [] });
    expect(prepare).toHaveBeenCalledWith(
      "SELECT tenant_id FROM tenant ORDER BY tenant_id LIMIT ?1",
    );
  });
});
