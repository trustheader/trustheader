import { parseDomain } from "../shared/domain";
import { record, validateAllowedKeys, validateRequiredString } from "./protocol";
import { type McpDataSource, projectOverviewPayload, sanitizeDomainPosture } from "./tools";

export const OVERVIEW_RESOURCE_URI = "trustheader://overview";
export const DOMAIN_POSTURE_URI_TEMPLATE = "trustheader://domains/{domain}/posture";

export const MCP_RESOURCES = Object.freeze([
  Object.freeze({
    uri: OVERVIEW_RESOURCE_URI,
    name: "Tenant Posture Overview",
    description:
      "Tenant-wide email-security posture KPIs, 30-day alignment summary, attention items, and undeliverable alert rule counts.",
    mimeType: "application/json",
  }),
]);

export const MCP_RESOURCE_TEMPLATES = Object.freeze([
  Object.freeze({
    uriTemplate: DOMAIN_POSTURE_URI_TEMPLATE,
    name: "Domain Posture",
    description:
      "Monitored domain verification state, required DNS records, DMARC rollout stage, and hosted SPF, MTA-STS, and BIMI state.",
    mimeType: "application/json",
  }),
]);

export type ResourceReadResult =
  | {
      readonly ok: true;
      readonly auditTarget: string;
      readonly result: {
        readonly contents: readonly [
          {
            readonly uri: string;
            readonly mimeType: "application/json";
            readonly text: string;
          },
        ];
      };
    }
  | {
      readonly ok: false;
      readonly auditTarget: string;
      readonly code: number;
      readonly message: string;
    };

export async function readMcpResource(
  params: unknown,
  tenantId: string,
  data: McpDataSource,
): Promise<ResourceReadResult> {
  const obj = record(params);
  if (obj === null) {
    return {
      ok: false,
      auditTarget: "unknown-resource",
      code: -32602,
      message: "Invalid params: expected an object with 'uri'.",
    };
  }
  const keysError = validateAllowedKeys(obj, ["uri"]);
  if (keysError !== null) {
    return {
      ok: false,
      auditTarget: "unknown-resource",
      code: -32602,
      message: keysError,
    };
  }
  const uriCheck = validateRequiredString(obj.uri, "uri", 512);
  if (!uriCheck.ok) {
    return {
      ok: false,
      auditTarget: "unknown-resource",
      code: -32602,
      message: uriCheck.error,
    };
  }

  const uri = uriCheck.value;
  if (uri === OVERVIEW_RESOURCE_URI) {
    if (data.getOverview === undefined) {
      return {
        ok: false,
        auditTarget: OVERVIEW_RESOURCE_URI,
        code: -32000,
        message: "Overview data source is not configured.",
      };
    }
    const raw = await data.getOverview(tenantId);
    const overview = projectOverviewPayload(raw);
    return {
      ok: true,
      auditTarget: OVERVIEW_RESOURCE_URI,
      result: {
        contents: [
          {
            uri: OVERVIEW_RESOURCE_URI,
            mimeType: "application/json",
            text: JSON.stringify(overview),
          },
        ],
      },
    };
  }

  const domain = parseDomainPostureUri(uri);
  if (domain !== null) {
    if (data.getDomainPosture === undefined) {
      return {
        ok: false,
        auditTarget: DOMAIN_POSTURE_URI_TEMPLATE,
        code: -32000,
        message: "Domain posture data source is not configured.",
      };
    }
    const raw = await data.getDomainPosture(tenantId, domain);
    if (raw === null) {
      return {
        ok: false,
        auditTarget: DOMAIN_POSTURE_URI_TEMPLATE,
        code: -32002,
        message: "Resource not found",
      };
    }
    const canonicalUri = `trustheader://domains/${domain}/posture`;
    return {
      ok: true,
      auditTarget: DOMAIN_POSTURE_URI_TEMPLATE,
      result: {
        contents: [
          {
            uri: canonicalUri,
            mimeType: "application/json",
            text: JSON.stringify(sanitizeDomainPosture(raw)),
          },
        ],
      },
    };
  }

  return {
    ok: false,
    auditTarget: "unknown-resource",
    code: -32002,
    message: "Resource not found",
  };
}

function parseDomainPostureUri(uri: string): string | null {
  const prefix = "trustheader://domains/";
  const suffix = "/posture";
  if (!uri.startsWith(prefix) || !uri.endsWith(suffix)) return null;
  const encoded = uri.slice(prefix.length, -suffix.length);
  if (encoded === "" || encoded.includes("/")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  return parseDomain(decoded);
}
