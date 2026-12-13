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
    await expectOperationMetric("prd-trustheader-ingest", "email", "success", async (context) => {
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

  it("records success and rejects via SMTP on deterministic inbound extraction rejection", async () => {
    const setReject = vi.fn();
    const raw = new TextEncoder().encode(
      `From: sender@source.invalid\r\nAuthentication-Results: receiver.invalid; spf=pass (${"x".repeat(5 * 1024)})\r\n\r\n`,
    );
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await expectOperationMetric("prd-trustheader-ingest", "email", "success", async (context) => {
        await ingest.email(
          {
            from: "sender@source.invalid",
            to: `inbound-${"a".repeat(48)}@reports.example.invalid`,
            headers: new Headers(),
            raw: new Blob([raw]).stream(),
            rawSize: raw.byteLength,
            setReject,
          } as never,
          {
            ...exportEnvironment,
            TELEMETRY_SERVICE_NAME: "prd-trustheader-ingest",
            REPORTING_DOMAIN: "reports.example.invalid",
            INBOUND_ANALYSIS_ENABLED: "true",
            INGEST_RECIPIENT_WINDOW_LIMIT: "120",
            INGEST_RATE_LIMITER: { limit: async () => ({ success: true }) },
            DB: inboundChannelDatabase(),
            INGEST_QUEUE: { send: vi.fn() },
          } as never,
          context as never,
        );
        expect(setReject).toHaveBeenCalledWith(
          "inbound extraction rejected: inbound-header-value-too-large",
        );
      });
    } finally {
      consoleLog.mockRestore();
    }
  });

  it("still throws and records error when inbound storage fails during extraction", async () => {
    const setReject = vi.fn();
    const raw = new TextEncoder().encode("From: sender@source.invalid\r\n\r\n");
    await expectOperationMetric("prd-trustheader-ingest", "email", "error", async (context) => {
      await expect(
        ingest.email(
          {
            from: "sender@source.invalid",
            to: `inbound-${"a".repeat(48)}@reports.example.invalid`,
            headers: new Headers(),
            raw: new Blob([raw]).stream(),
            rawSize: raw.byteLength,
            setReject,
          } as never,
          {
            ...exportEnvironment,
            TELEMETRY_SERVICE_NAME: "prd-trustheader-ingest",
            REPORTING_DOMAIN: "reports.example.invalid",
            INBOUND_ANALYSIS_ENABLED: "true",
            INGEST_RECIPIENT_WINDOW_LIMIT: "120",
            INGEST_RATE_LIMITER: { limit: async () => ({ success: true }) },
            DB: inboundChannelDatabase({ failDomains: true }),
            INGEST_QUEUE: { send: vi.fn() },
          } as never,
          context as never,
        ),
      ).rejects.toThrow("database unavailable");
      expect(setReject).not.toHaveBeenCalled();
    });
  });

  it("exports a counter for a real processor queue invocation under its deployed name", async () => {
    const retry = vi.fn();
    await expectOperationMetric(
      "prd-trustheader-processor",
      "queue",
      "success",
      async (context) => {
        await processor.queue(
          {
            queue: "fixture-dlq",
            messages: [{ body: null, attempts: 1, retry }],
          } as never,
          { ...exportEnvironment, TELEMETRY_SERVICE_NAME: "prd-trustheader-processor" } as never,
          context as never,
        );
        expect(retry).toHaveBeenCalledOnce();
      },
    );
  });
});

function inboundChannelDatabase(options: { readonly failDomains?: boolean } = {}): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind() {
          return {
            all: async () => {
              if (sql.includes("FROM inbound_channel")) {
                return {
                  results: [
                    {
                      tenant_id: "tenant-shape",
                      channel_id: "c".repeat(32),
                      opt_in_state: "enabled",
                      provider_path: "google-workspace",
                    },
                  ],
                };
              }
              if (options.failDomains) throw new Error("database unavailable");
              return { results: [{ domain: "tenant.invalid" }] };
            },
            first: async () => null,
            run: async () => undefined,
          };
        },
      };
    },
  } as unknown as D1Database;
}

async function expectOperationMetric(
  service: string,
  operation: string,
  outcome: "success" | "error",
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
          { key: "dmarc.outcome", value: { stringValue: outcome } },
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
