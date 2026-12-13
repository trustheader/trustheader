import { authenticateAccessRequest } from "../../security/access";
import { apiAccessErrorResponse, apiError, apiSuccess } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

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

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "POST", path: "/api/v1/proof-dns/scratch" },
  { method: "POST", path: "/api/v1/proof-dns/teardown" },
  { method: "POST", path: "/api/v1/proof-dns/hosted-spf-fixture-teardown" },
];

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
  if ([...url.searchParams].length !== 0) return invalidRequest();
  const body = await readJsonObject(request, MAXIMUM_BODY_BYTES);
  const input = body === null ? null : proofInput(url.pathname, body);
  if (input === null) return invalidRequest();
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

async function readJsonObject(
  request: Request,
  maximumBytes: number,
): Promise<Record<string, unknown> | null> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/json"
  ) {
    return null;
  }
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maximumBytes)) {
    return null;
  }
  const reader = request.body?.getReader();
  if (reader === undefined) return null;
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maximumBytes) return null;
      parts.push(part.value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  } finally {
    await reader.cancel();
  }
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Invalid request");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
