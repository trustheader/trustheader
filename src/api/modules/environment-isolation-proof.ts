import type { TenantDatabase } from "../../data/tenant";
import { prepareTenantScoped } from "../../data/tenant";
import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
  type SecretStoreBinding,
} from "../../security/access";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

export const ENVIRONMENT_ISOLATION_PROOF_PATH = "/__proof/environment-isolation";

const markerPattern = /^[0-9a-f]{40}-(?:staging|production)$/u;
const objectPrefix = "proof/environment-isolation/";
const maximumBodyBytes = 96;

export interface EnvironmentIsolationProofBucket {
  put(
    key: string,
    value: Uint8Array,
    options?: { customMetadata?: Record<string, string> },
  ): Promise<unknown>;
  head(key: string): Promise<unknown | null>;
  delete(key: string): Promise<void>;
}

export interface EnvironmentIsolationProofDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification?: AccessVerificationOptions;
  readonly tenantId: string;
  readonly database?: TenantDatabase;
  readonly storage?: EnvironmentIsolationProofBucket;
  readonly sameEnvironmentSecret?: SecretStoreBinding;
  readonly oppositeEnvironmentSecret?: SecretStoreBinding;
}

interface StoredProof {
  readonly marker: string;
  readonly object_key: string;
}

interface ProofState {
  readonly database: boolean;
  readonly storage: boolean;
}

export async function handle(
  request: Request,
  dependencies: EnvironmentIsolationProofDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== ENVIRONMENT_ISOLATION_PROOF_PATH) return null;

  let identity;
  try {
    identity = await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (
    typeof identity.common_name !== "string" ||
    identity.common_name.trim() === "" ||
    (typeof identity.email === "string" && identity.email.trim() !== "")
  ) {
    return apiError(403, "access-denied", "Access denied");
  }

  const { database, storage } = dependencies;
  if (database === undefined || storage === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  const proofDependencies: RequiredProofStorage = { ...dependencies, database, storage };

  if (request.method !== "GET" && request.method !== "POST" && request.method !== "DELETE") {
    return apiError(405, "method-not-allowed", "Method not allowed", {
      allow: "GET, POST, DELETE",
    });
  }

  const marker = await requestMarker(request, url);
  if (marker === null) return apiError(400, "invalid-request", "Invalid request");

  const secretProof = await proveSecretBoundary(dependencies);
  if (secretProof !== "verified") {
    return apiError(503, "internal-error", "Environment secret isolation is unavailable");
  }

  try {
    if (request.method === "POST") {
      const result = await createProof(proofDependencies, marker);
      if (result === "conflict") {
        return apiError(409, "invalid-request", "A different isolation proof is already active");
      }
    } else if (request.method === "DELETE") {
      await removeProof(proofDependencies, marker);
    }

    const state = await readProof(proofDependencies, marker);
    const expectedPresent = request.method !== "DELETE";
    if (
      request.method !== "GET" &&
      (state.database !== expectedPresent || state.storage !== expectedPresent)
    ) {
      return apiError(503, "internal-error", "Environment isolation proof did not read back");
    }
    return apiSuccess({
      marker,
      state,
      secrets: { sameEnvironment: "readable", oppositeEnvironment: "unbound" },
    });
  } catch {
    return apiError(503, "internal-error", "Environment isolation proof is unavailable");
  }
}

async function proveSecretBoundary(
  dependencies: EnvironmentIsolationProofDependencies,
): Promise<"verified" | "failed"> {
  if (
    dependencies.sameEnvironmentSecret === undefined ||
    dependencies.oppositeEnvironmentSecret !== undefined
  ) {
    return "failed";
  }
  try {
    const value = await dependencies.sameEnvironmentSecret.get();
    return typeof value === "string" && value.length > 0 ? "verified" : "failed";
  } catch {
    return "failed";
  }
}

async function createProof(
  dependencies: RequiredProofStorage,
  marker: string,
): Promise<"created" | "conflict"> {
  const objectKey = proofObjectKey(marker);
  await dependencies.storage.put(objectKey, new Uint8Array([0]), {
    customMetadata: { purpose: "temporary-environment-isolation-proof" },
  });
  try {
    await prepareTenantScoped(
      dependencies.database,
      dependencies.tenantId,
      `INSERT INTO environment_isolation_proof (tenant_id, marker, object_key, created_at)
       VALUES (?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT (tenant_id) DO NOTHING`,
      [marker, objectKey],
    ).run();
    const stored = await currentProof(dependencies);
    if (stored?.marker === marker && stored.object_key === objectKey) return "created";
    await dependencies.storage.delete(objectKey);
    return "conflict";
  } catch (error) {
    await dependencies.storage.delete(objectKey);
    throw error;
  }
}

async function removeProof(dependencies: RequiredProofStorage, marker: string): Promise<void> {
  const objectKey = proofObjectKey(marker);
  await dependencies.storage.delete(objectKey);
  await prepareTenantScoped(
    dependencies.database,
    dependencies.tenantId,
    `DELETE FROM environment_isolation_proof
     WHERE tenant_id = ? AND marker = ? AND object_key = ?`,
    [marker, objectKey],
  ).run();
}

async function readProof(dependencies: RequiredProofStorage, marker: string): Promise<ProofState> {
  const objectKey = proofObjectKey(marker);
  const [stored, object] = await Promise.all([
    prepareTenantScoped(
      dependencies.database,
      dependencies.tenantId,
      `SELECT marker, object_key
       FROM environment_isolation_proof
       WHERE tenant_id = ? AND marker = ? AND object_key = ?`,
      [marker, objectKey],
    ).first() as Promise<StoredProof | null>,
    dependencies.storage.head(objectKey),
  ]);
  return {
    database: stored?.marker === marker && stored.object_key === objectKey,
    storage: object !== null,
  };
}

async function currentProof(dependencies: RequiredProofStorage): Promise<StoredProof | null> {
  return prepareTenantScoped(
    dependencies.database,
    dependencies.tenantId,
    `SELECT marker, object_key
     FROM environment_isolation_proof
     WHERE tenant_id = ?`,
  ).first() as Promise<StoredProof | null>;
}

type RequiredProofStorage = EnvironmentIsolationProofDependencies & {
  readonly database: TenantDatabase;
  readonly storage: EnvironmentIsolationProofBucket;
};

async function requestMarker(request: Request, url: URL): Promise<string | null> {
  if (request.method === "GET") {
    if (hasRequestBody(request) || [...url.searchParams.keys()].some((key) => key !== "marker")) {
      return null;
    }
    const values = url.searchParams.getAll("marker");
    const marker = values[0];
    return values.length === 1 && marker !== undefined && markerPattern.test(marker)
      ? marker
      : null;
  }
  if (request.method !== "POST" && request.method !== "DELETE") return null;
  if ([...url.searchParams].length !== 0) return null;
  const body = await boundedJsonObject(request);
  if (body === null || Object.keys(body).length !== 1 || typeof body.marker !== "string") {
    return null;
  }
  return markerPattern.test(body.marker) ? body.marker : null;
}

async function boundedJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/json"
  ) {
    return null;
  }
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maximumBodyBytes)) {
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
      if (length > maximumBodyBytes) return null;
      parts.push(part.value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  } finally {
    await reader.cancel();
  }
}

function proofObjectKey(marker: string): string {
  return `${objectPrefix}${marker}`;
}
