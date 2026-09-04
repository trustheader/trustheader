import { describe, expect, it, vi } from "vitest";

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

  it("exports direct OTLP telemetry for a read-only DNS read-back RPC", async () => {
    const originalFetch = globalThis.fetch;
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(new Response(null)));
    const pending: Promise<unknown>[] = [];
    globalThis.fetch = fetch;

    try {
      const entrypoint = new ReportAuthorizationDnsEntrypoint(
        {
          props: { tenantId: "tenant-a" },
          waitUntil(promise: Promise<unknown>) {
            pending.push(promise);
          },
        } as never,
        {
          REPORTING_DOMAIN: "reports.example.invalid",
          OTLP_EXPORT_ENDPOINT: "https://collector.example.invalid/otlp",
          OTLP_EXPORT_AUTHORIZATION: "Bearer test-only",
          OTLP_DEPLOYMENT_RUN_ID: "123.1",
        } as never,
      );

      await expect(
        entrypoint.readBack({ name: "outside.example.invalid", type: "TXT" }),
      ).resolves.toEqual({ status: "denied" });
      await Promise.all(pending);

      const metricsCall = fetch.mock.calls.find(([url]) => String(url).endsWith("/v1/metrics"));
      expect(metricsCall).toBeDefined();
      const payload = JSON.parse(String(metricsCall?.[1]?.body));
      expect(payload.resourceMetrics[0].resource.attributes).toContainEqual({
        key: "service.name",
        value: { stringValue: "dmarc-reporties-report-authorization-dns" },
      });
      expect(
        payload.resourceMetrics[0].scopeMetrics[0].metrics[0].sum.dataPoints[0].attributes,
      ).toContainEqual({
        key: "dmarc.operation",
        value: { stringValue: "rpc" },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
