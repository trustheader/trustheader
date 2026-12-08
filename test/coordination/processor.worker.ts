import processor from "../../src/workers/processor";
import { handlePublicRequest } from "../../src/workers/public";

export { TenantCoordinator } from "../../src/workers/processor";
export { ReleaseProofState } from "../../src/workers/public";

type ProofTestEnvironment = Cloudflare.ProcessorEnv & {
  readonly TLSRPT_RATE_LIMITER: RateLimit;
  readonly OTLP_DEPLOYMENT_RUN_ID: string;
};

// The test pool shares one local script for the public mount and the processor consumer.
export default {
  fetch(request: Request, env: ProofTestEnvironment): Promise<Response> {
    return handlePublicRequest(request, env);
  },
  queue: processor.queue,
  scheduled: processor.scheduled,
} satisfies ExportedHandler<ProofTestEnvironment>;
