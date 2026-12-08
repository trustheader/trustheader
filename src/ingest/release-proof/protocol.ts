export const PROOF_PATH = "/v1/tls?release-proof=v1";
export const PROOF_QUERY = "?release-proof=v1";
export const PROOF_HEADER = "x-release-proof";
export const PROOF_CONTENT_TYPE = "application/tlsrpt+json";
export const PROOF_KIND = "release-ingest-proof-v1";
export const PROOF_PREFIX = "release-proof/v1/";
export const PROOF_MAX_BYTES = 4096;
export const PROOF_MAX_TTL_MS = 30 * 60_000;
export const PROOF_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
export const PROOF_DIGEST = /^[a-f0-9]{64}$/u;
export const PROOF_RUN = /^[1-9][0-9]{0,19}\.[1-9][0-9]{0,9}$/u;

export interface ProofPointer {
  readonly kind: typeof PROOF_KIND;
  readonly proofId: string;
  readonly deploymentRunId: string;
  readonly bodySha256: string;
  readonly expiresAt: number;
}

export const PROOF_DOMAIN = "release-proof.example.invalid";
export const PROOF_START = "2026-01-01T00:00:00Z";
export const PROOF_END = "2026-01-02T00:00:00Z";

/** Own the backing buffer for Web Crypto and request bodies. */
export function encodeProofText(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(text));
}

/** Exact bytes, not a caller-provided report template. The attempt ID is the only variable. */
export function proofBody(proofId: string): Uint8Array<ArrayBuffer> {
  return encodeProofText(
    JSON.stringify({
      "organization-name": "Synthetic release proof",
      "date-range": { "start-datetime": PROOF_START, "end-datetime": PROOF_END },
      "contact-info": `mailto:proof@${PROOF_DOMAIN}`,
      "report-id": proofId,
      policies: [
        {
          policy: { "policy-type": "no-policy-found", "policy-domain": PROOF_DOMAIN },
          summary: { "total-successful-session-count": 7, "total-failure-session-count": 0 },
          "failure-details": [],
        },
      ],
    }),
  );
}

export function proofObjectKey(proofId: string, expiresAt: number): string {
  return `${PROOF_PREFIX}${String(expiresAt).padStart(16, "0")}/${proofId}.json`;
}

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

export function isLiveExpiry(expiresAt: number, now = Date.now()): boolean {
  return Number.isSafeInteger(expiresAt) && expiresAt > now && expiresAt <= now + PROOF_MAX_TTL_MS;
}

export const ISSUE_PROOF_SQL = `INSERT INTO release_ingest_proof
  (proof_id, deployment_run_id, release_sha, body_sha256, permit_sha256, expires_at)
  VALUES (?, ?, ?, ?, ?, ?)`;

const READ_RECEIPT_SQL = `SELECT processed_at, parsed_report_id, parsed_policy_count,
  parsed_success_count, parsed_failure_count FROM release_ingest_proof
  WHERE proof_id = ? AND deployment_run_id = ? AND release_sha = ?
    AND body_sha256 = ? AND expires_at = ? AND expires_at > unixepoch('subsec') * 1000`;

interface ReleaseProbeTransport {
  query(
    sql: string,
    params: readonly (string | number)[],
  ): Promise<readonly Record<string, unknown>[]>;
  submit(body: Uint8Array<ArrayBuffer>, permit: string): Promise<number>;
}

/** Shared by the production entry point and the no-deploy, mounted proof. */
export async function runReleaseIngestProof({
  deploymentRunId,
  releaseSha,
  transport,
  now = Date.now,
  pause = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  waitMs = 180_000,
}: {
  readonly deploymentRunId: string;
  readonly releaseSha: string;
  readonly transport: ReleaseProbeTransport;
  readonly now?: () => number;
  readonly pause?: (ms: number) => Promise<void>;
  readonly waitMs?: number;
}): Promise<void> {
  if (!PROOF_RUN.test(deploymentRunId) || !/^[0-9a-f]{40}$/u.test(releaseSha)) {
    throw new Error("Synthetic ingest release identity is invalid");
  }
  const issuedAt = now();
  const expiresAt = issuedAt + 20 * 60_000;
  const proofId = crypto.randomUUID();
  const permit = hex(crypto.getRandomValues(new Uint8Array(32)));
  const body = proofBody(proofId);
  const bodySha256 = await sha256(body);
  const permitSha256 = await sha256(encodeProofText(permit));
  const match = [proofId, deploymentRunId, releaseSha, bodySha256, expiresAt];
  await transport.query(ISSUE_PROOF_SQL, [...match.slice(0, 4), permitSha256, expiresAt]);
  if ((await transport.submit(body, `${proofId}.${permit}`)) !== 201) {
    throw new Error("Synthetic ingest was not accepted for enqueue");
  }
  const deadline = Math.min(issuedAt + waitMs, expiresAt);
  // A count also bounds the runner if the clock moves backwards.
  for (let attempt = 0; attempt < 90 && now() < deadline; attempt++) {
    const rows = await transport.query(READ_RECEIPT_SQL, match);
    const receipt = rows[0];
    const processedAt = receipt?.processed_at;
    const checkedAt = now();
    if (
      rows.length === 1 &&
      Number.isSafeInteger(processedAt) &&
      typeof processedAt === "number" &&
      processedAt >= issuedAt &&
      processedAt < expiresAt &&
      checkedAt < deadline &&
      receipt?.parsed_report_id === proofId &&
      receipt.parsed_policy_count === 1 &&
      receipt.parsed_success_count === 7 &&
      receipt.parsed_failure_count === 0
    )
      return;
    const remaining = deadline - checkedAt;
    if (remaining > 0) await pause(Math.min(2000, remaining));
  }
  throw new Error("Synthetic ingest was enqueued but no fresh processor receipt was confirmed");
}
