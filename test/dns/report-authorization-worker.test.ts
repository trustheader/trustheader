import { describe, expect, it } from "vitest";

import ReportAuthorizationDnsEntrypoint from "../../src/workers/report-authorization-dns";

describe("report-authorization DNS Worker entrypoint", () => {
  it("registers a fail-closed handler without exposing an HTTP capability", async () => {
    const entrypoint = new ReportAuthorizationDnsEntrypoint(
      { props: { tenantId: "tenant-a" } } as never,
      {} as never,
    );

    const response = await entrypoint.fetch(
      new Request("https://service-binding.example.invalid/anything"),
    );

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("");
  });
});
