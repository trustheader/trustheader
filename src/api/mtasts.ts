import { generateMtastsPolicyPreview } from "../assessment/checks/mtasts/generation";
import { parseMxRecords } from "../assessment/checks/mx/dns";
import type { MonitoredDomainStore } from "../data/domains";
import { normalizeMonitoredDomain } from "../domains/records";
import {
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from "../security/access";
import { DnsResolutionError, type DnsResponse, type Resolver } from "../shared/resolver";
import { apiInvalidRequest } from "./contract";
import { apiAccessErrorResponse, apiError, apiSuccess } from "./http";

export const MTASTS_PREVIEW_PATH = "/api/v1/mta-sts/preview";

export interface MtastsPreviewDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly domains?: MonitoredDomainStore;
  readonly createVerificationResolver?: () => Resolver;
}

export async function handleMtastsPreviewRequest(
  request: Request,
  dependencies: MtastsPreviewDependencies,
): Promise<Response> {
  try {
    await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", {
      allow: "GET",
    });
  }
  if (request.body !== null) return apiInvalidRequest("Invalid request");

  const url = new URL(request.url);
  const parameters = [...url.searchParams.keys()];
  const policyDomains = url.searchParams.getAll("policyDomain");
  if (parameters.some((key) => key !== "policyDomain") || policyDomains.length !== 1) {
    return apiInvalidRequest("Invalid request");
  }
  const policyDomain = normalizeMonitoredDomain(policyDomains[0] ?? "");
  if (policyDomain === null) return apiInvalidRequest("Invalid request");

  const domains = dependencies.domains;
  const createResolver = dependencies.createVerificationResolver;
  if (domains === undefined || createResolver === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }

  let monitored;
  try {
    monitored = await domains.find(dependencies.tenantId, policyDomain);
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
  if (monitored?.tenant_id !== dependencies.tenantId || monitored.domain !== policyDomain) {
    return apiError(404, "resource-not-found", "Monitored domain not found");
  }

  let mxResponse: DnsResponse | undefined;
  try {
    const resolver = createResolver();
    const preview = await generateMtastsPolicyPreview({
      domain: policyDomain,
      resolver: {
        async query(name, type, options) {
          const response = await resolver.query(name, type, options);
          mxResponse = response;
          return response;
        },
      },
    });
    return apiSuccess({ preview });
  } catch (error) {
    if (isNullMxResponse(mxResponse)) {
      return apiError(
        422,
        "invalid-request",
        "MTA-STS is not applicable to domains publishing a null MX record (RFC 7505)",
      );
    }
    if (isUnresolvableMxResponse(mxResponse)) {
      return apiError(
        422,
        "invalid-request",
        "MTA-STS preview is unavailable for the current MX state",
      );
    }
    if (mxResponse !== undefined || error instanceof DnsResolutionError) {
      return apiError(503, "internal-error", "MTA-STS preview is temporarily unavailable");
    }
    return apiError(500, "internal-error", "Internal server error");
  }
}

function isNullMxResponse(response: DnsResponse | undefined): boolean {
  if (response?.transport !== "json" || response.message.Status !== 0) return false;
  const records = parseMxRecords(response.message);
  return records.length === 1 && records[0]?.preference === 0 && records[0]?.host === "";
}

function isUnresolvableMxResponse(response: DnsResponse | undefined): boolean {
  if (response?.transport !== "json") return false;
  return (
    response.message.Status === 3 ||
    (response.message.Status === 0 &&
      !response.message.Answer?.some((record) => record.type === 15))
  );
}
