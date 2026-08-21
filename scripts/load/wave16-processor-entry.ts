import processor, { TenantCoordinator } from "../../src/workers/processor";

export { TenantCoordinator };

const isolatedAnalytics: AnalyticsEngineDataset = {
  writeDataPoint(): void {
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "info",
        event: "wave16.analytics-write-skipped",
        worker: "processor",
      }),
    );
  },
};

export default {
  async queue(batch: MessageBatch, env: Cloudflare.ProcessorEnv): Promise<void> {
    await processor.queue?.(batch, { ...env, ANALYTICS: isolatedAnalytics });
  },
} satisfies ExportedHandler<Cloudflare.ProcessorEnv>;
