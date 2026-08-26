import { DurableObject } from "cloudflare:workers";

import type { InboundAdmissionLimits, InboundAdmissionPolicy } from "./admission";

/**
 * Fail-closed deployment seam. The phase-1 inbound lane replaces this stub
 * with the tenant-global atomic reservation implementation before enablement.
 */
export class InboundAdmissionState
  extends DurableObject<Cloudflare.IngestEnv>
  implements InboundAdmissionPolicy
{
  reserve(_input: {
    readonly tenantId: string;
    readonly rawSize: number;
    readonly receivedAt: string;
    readonly limits: InboundAdmissionLimits;
  }): Promise<"admit" | "quota-exhausted" | "rate-limited" | "cardinality-exhausted"> {
    return Promise.reject(new Error("inbound admission state is not implemented"));
  }
}
