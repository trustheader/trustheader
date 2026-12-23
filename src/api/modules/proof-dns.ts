import { authenticateAccessRequest } from "../../security/access";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess } from "../http";
import { hasJsonContentType, readRequestJsonObject } from "../request-body";

const scratchPath = "/api/v1/proof-dns/scratch";
const teardownPath = "/api/v1/proof-dns/teardown";
const hostedSpfFixtureTeardownPath = "/api/v1/proof-dns/hosted-spf-fixture-teardown";
const MAXIMUM_BODY_BYTES = 4_608;

type ProofDnsFailureStage = "target-state" | "parent-read" | "publication" | "read-back";

type ProofDnsResult =
  | {
      readonly status: "verified" | "already-verified" | "denied" | "conflict" | "stale-current";
    }
  | { readonly status: "unavailable"; readonly stage?: ProofDnsFailureStage };

export interface ProofDnsApi {
  proofScratchWrite(input: {
    readonly name: string;
    readonly type: "TXT";
    readonly value: string;
  }): Promise<ProofDnsResult>;
  proofTeardown(input: { readonly name: string; readonly type: "TXT" }): Promise<ProofDnsResult>;
  proofHostedSpfFixtureTeardown(input: { readonly policyDomain: string }): Promise<ProofDnsResult>;
}

export const routes = [
  { method: "POST", path: "/api/v1/proof-dns/scratch", access: "admin", handler: handle },
  { method: "POST", path: "/api/v1/proof-dns/teardown", access: "admin", handler: handle },
  {
    method: "POST",
    path: "/api/v1/proof-dns/hosted-spf-fixture-teardown",
    access: "admin",
    handler: handle,
  },
] as const satisfies readonly ApiRouteDescriptor[];

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (
    url.pathname !== scratchPath &&
    url.pathname !== teardownPath &&
    url.pathname !== hostedSpfFixtureTeardownPath
  ) {
    return null;
  }
  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== "POST") {
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: "POST" });
  }
  if ([...url.searchParams].length !== 0) return apiInvalidRequest("Invalid request");
  const body = hasJsonContentType(request)
    ? await readRequestJsonObject(request, MAXIMUM_BODY_BYTES)
    : null;
  const input = body === null ? null : proofInput(url.pathname, body);
  if (input === null) return apiInvalidRequest("Invalid request");
  const proofDns = context.proofDns;
  if (proofDns === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  if (
    url.pathname === hostedSpfFixtureTeardownPath &&
    typeof (proofDns as Partial<ProofDnsApi>).proofHostedSpfFixtureTeardown !== "function"
  ) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    const result =
      url.pathname === scratchPath
        ? await proofDns.proofScratchWrite(input as ScratchInput)
        : url.pathname === teardownPath
          ? await proofDns.proofTeardown(input as TeardownInput)
          : await proofDns.proofHostedSpfFixtureTeardown(input as HostedSpfFixtureTeardownInput);
    if (result.status === "denied") return apiError(403, "access-denied", "Access denied");
    if (result.status === "conflict" || result.status === "stale-current") {
      return apiError(
        409,
        "invalid-request",
        result.status === "stale-current"
          ? "Proof DNS current record state is stale"
          : "Proof DNS record state conflict",
      );
    }
    if (result.status === "unavailable") {
      return apiError(503, "internal-error", unavailableMessage(result.stage));
    }
    return apiSuccess({ result });
  } catch {
    return apiError(503, "internal-error", "Proof DNS operation is unavailable");
  }
}

function unavailableMessage(stage: unknown): string {
  return isProofDnsFailureStage(stage)
    ? `Proof DNS operation is unavailable during ${stage}.`
    : "Proof DNS operation is unavailable";
}

function isProofDnsFailureStage(value: unknown): value is ProofDnsFailureStage {
  return (
    value === "target-state" ||
    value === "parent-read" ||
    value === "publication" ||
    value === "read-back"
  );
}

interface TeardownInput {
  readonly name: string;
  readonly type: "TXT";
}

interface ScratchInput extends TeardownInput {
  readonly value: string;
}

interface HostedSpfFixtureTeardownInput {
  readonly policyDomain: string;
}

function proofInput(
  pathname: string,
  body: Record<string, unknown>,
): ScratchInput | TeardownInput | HostedSpfFixtureTeardownInput | null {
  if (pathname === hostedSpfFixtureTeardownPath) {
    return Object.keys(body).length === 1 &&
      typeof body.policyDomain === "string" &&
      body.policyDomain.trim().length > 0 &&
      body.policyDomain.length <= 253
      ? { policyDomain: body.policyDomain }
      : null;
  }
  const expectedKeys = pathname === scratchPath ? ["name", "type", "value"] : ["name", "type"];
  const keys = Object.keys(body);
  if (keys.length !== expectedKeys.length || keys.some((key) => !expectedKeys.includes(key))) {
    return null;
  }
  if (
    typeof body.name !== "string" ||
    body.name.trim().length === 0 ||
    body.name.length > 253 ||
    body.type !== "TXT"
  ) {
    return null;
  }
  if (pathname === scratchPath) {
    if (
      typeof body.value !== "string" ||
      body.value.trim().length === 0 ||
      body.value.length > 4096
    ) {
      return null;
    }
    return { name: body.name, type: "TXT", value: body.value };
  }
  return { name: body.name, type: "TXT" };
}
