import { describe, expect, it, vi } from "vitest";

import ingest from "../../src/workers/ingest";
import processor from "../../src/workers/processor";

const exportEnvironment = {
  OTLP_EXPORT_ENDPOINT: "https://collector.example.invalid/otlp",
  OTLP_EXPORT_AUTHORIZATION: "Bearer test-only",
  OTLP_DEPLOYMENT_RUN_ID: "123.1",
  DEPLOYMENT_ENVIRONMENT_NAME: "production",
};

describe("production Worker operation telemetry", () => {
  it("exports a counter for a real ingest email invocation under its deployed name", async () => {
    const setReject = vi.fn();
    await expectOperationMetric("prd-trustheader-ingest", "email", async (context) => {
      await ingest.email(
        { to: "recipient@other.invalid", setReject } as never,
        {
          ...exportEnvironment,
          TELEMETRY_SERVICE_NAME: "prd-trustheader-ingest",
          REPORTING_DOMAIN: "reports.example.invalid",
          OUT_OF_SCOPE_MAIL_DISPOSITION: "reject",
        } as never,
        context as never,
      );
      expect(setReject).toHaveBeenCalledOnce();
    });
  });

  it("exports a counter for a real processor queue invocation under its deployed name", async () => {
    const retry = vi.fn();
    await expectOperationMetric("prd-trustheader-processor", "queue", async (context) => {
      await processor.queue(
        {
          queue: "fixture-dlq",
          messages: [{ body: null, attempts: 1, retry }],
        } as never,
        { ...exportEnvironment, TELEMETRY_SERVICE_NAME: "prd-trustheader-processor" } as never,
        context as never,
      );
      expect(retry).toHaveBeenCalledOnce();
    });
  });
});

async function expectOperationMetric(
  service: string,
  operation: string,
  invoke: (context: Pick<ExecutionContext, "waitUntil">) => Promise<void>,
): Promise<void> {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null));
  const pending: Promise<unknown>[] = [];
  vi.stubGlobal("fetch", fetch);
  try {
    await invoke({
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
    });
    await Promise.all(pending);

    const metricRequests = fetch.mock.calls.filter(([url]) => String(url).endsWith("/v1/metrics"));
    expect(metricRequests).toHaveLength(1);
    const payload = JSON.parse(String(metricRequests[0]?.[1]?.body));
    const resource = payload.resourceMetrics[0];
    expect(resource.resource.attributes).toContainEqual({
      key: "service.name",
      value: { stringValue: service },
    });
    const metric = resource.scopeMetrics[0].metrics.find(
      (item: { name: string }) => item.name === "dmarc.worker.operations",
    );
    expect(metric?.sum.dataPoints).toEqual([
      {
        attributes: expect.arrayContaining([
          { key: "dmarc.operation", value: { stringValue: operation } },
          { key: "dmarc.outcome", value: { stringValue: "success" } },
        ]),
        startTimeUnixNano: expect.any(String),
        timeUnixNano: expect.any(String),
        asInt: "1",
      },
    ]);
  } finally {
    await Promise.all(pending);
    vi.unstubAllGlobals();
  }
}
