import { decodeDirectArchiveBytes } from "../../storage/report-processor";
import { ReceiptIngestBudget, ReceiptIngestBudgetError } from "../budget";
import { DecodeError } from "../decode";
import { parseTlsRptReport } from "../parse";
import { readProofBytes } from "./intake";
import {
  isLiveExpiry,
  type ProofPointer,
  PROOF_DIGEST,
  PROOF_DOMAIN,
  PROOF_ID,
  PROOF_KIND,
  PROOF_MAX_BYTES,
  PROOF_PREFIX,
  PROOF_RUN,
  proofObjectKey,
  sha256,
} from "./protocol";
import type { ReleaseProofNamespace } from "./state";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Includes malformed reserved envelopes and legacy pointers to the reserved prefix. */
export function isReservedProofMessage(value: unknown): boolean {
  const outer = record(value);
  const nested = record(outer?.body);
  return [outer, nested].some(
    (body) =>
      body?.kind === PROOF_KIND ||
      (typeof body?.r2Key === "string" && body.r2Key.startsWith(PROOF_PREFIX)),
  );
}

function proofPointer(value: unknown): ProofPointer | null {
  const body = record(value);
  if (
    body?.kind !== PROOF_KIND ||
    Object.keys(body).length !== 5 ||
    typeof body.proofId !== "string" ||
    !PROOF_ID.test(body.proofId) ||
    typeof body.deploymentRunId !== "string" ||
    !PROOF_RUN.test(body.deploymentRunId) ||
    typeof body.bodySha256 !== "string" ||
    !PROOF_DIGEST.test(body.bodySha256) ||
    typeof body.expiresAt !== "number" ||
    !isLiveExpiry(body.expiresAt)
  )
    return null;
  return {
    kind: PROOF_KIND,
    proofId: body.proofId,
    deploymentRunId: body.deploymentRunId,
    bodySha256: body.bodySha256,
    expiresAt: body.expiresAt,
  };
}

interface ProofStores {
  readonly database: D1Database;
  readonly archive: R2Bucket;
  readonly coordination: ReleaseProofNamespace;
}

export async function processReleaseProof({
  value,
  stores,
  deploymentRunId,
  maximumRawBytes,
  maximumDecompressedBytes,
}: {
  readonly value: unknown;
  readonly stores: ProofStores;
  readonly deploymentRunId: string | undefined;
  readonly maximumRawBytes: number;
  readonly maximumDecompressedBytes: number;
}): Promise<void> {
  const pointer = proofPointer(value);
  if (pointer === null || pointer.deploymentRunId !== deploymentRunId) return;
  const { proofId, bodySha256, expiresAt } = pointer;
  const { database, archive, coordination } = stores;
  const match = [proofId, deploymentRunId, bodySha256, expiresAt];
  const identity = `proof_id = ? AND deployment_run_id = ? AND body_sha256 = ? AND expires_at = ?`;
  const pending = await database
    .prepare(`SELECT 1 AS pending FROM release_ingest_proof
    WHERE ${identity} AND processed_at IS NULL AND expires_at > unixepoch('subsec') * 1000`)
    .bind(...match)
    .first<number>("pending");
  if (pending !== 1 || !(await coordination.getByName(proofId).isBurned(expiresAt))) return;

  const object = await archive.get(proofObjectKey(proofId, expiresAt));
  if (object === null) throw new Error("Synthetic proof archive is unavailable");
  if (object.size < 1 || object.size > Math.min(PROOF_MAX_BYTES, maximumRawBytes)) {
    await object.body.cancel();
    return;
  }
  const bytes = await readProofBytes(object.body, object.size);
  if (bytes === null || (await sha256(bytes)) !== bodySha256) return;

  const budget = new ReceiptIngestBudget();
  let parsed: ReturnType<typeof parseTlsRptReport>;
  try {
    const reports = await decodeDirectArchiveBytes(
      bytes,
      `${proofId}.json`,
      maximumDecompressedBytes,
      budget,
    );
    const payload = reports[0]?.payload;
    if (reports.length !== 1 || payload?.format !== "json" || payload.containerDepth !== 0) return;
    parsed = parseTlsRptReport(payload.bytes, budget);
  } catch (error) {
    if (error instanceof DecodeError || error instanceof ReceiptIngestBudgetError) return;
    throw error;
  }
  const data = parsed.data;
  const policy = data?.policies[0];
  if (
    !parsed.ok ||
    data?.reportId !== proofId ||
    data.policies.length !== 1 ||
    policy?.policy.policyDomain !== PROOF_DOMAIN ||
    policy.policy.policyType !== "no-policy-found" ||
    policy.summary.totalSuccessfulSessionCount !== 7 ||
    policy.summary.totalFailureSessionCount !== 0 ||
    policy.failureDetails.length !== 0
  )
    return;

  // The single-row update is idempotent, not an intake lock. D1's clock fences late commits.
  await database
    .prepare(`UPDATE release_ingest_proof
    SET processed_at = CAST(unixepoch('subsec') * 1000 AS INTEGER), parsed_report_id = ?,
        parsed_policy_count = ?, parsed_success_count = ?, parsed_failure_count = ?
    WHERE ${identity} AND processed_at IS NULL AND expires_at > unixepoch('subsec') * 1000`)
    .bind(
      data.reportId,
      data.policies.length,
      policy.summary.totalSuccessfulSessionCount,
      policy.summary.totalFailureSessionCount,
      ...match,
    )
    .run();
}

const CLEANUP_LIMIT = 32;

/** Sweep orphaned objects without a database read, then reclaim expired attempts. */
export async function sweepReleaseProofs({
  database,
  archive,
  coordination,
}: ProofStores): Promise<void> {
  const now = Date.now();
  // R2 lists lexicographically. The fixed-width epoch sorts before the unique object name.
  const { objects } = await archive.list({ prefix: PROOF_PREFIX, limit: CLEANUP_LIMIT });
  const expired = objects
    .filter(({ key }) => {
      const [expiry] = key.slice(PROOF_PREFIX.length).split("/", 1);
      return expiry !== undefined && /^[0-9]{16}$/u.test(expiry) && Number(expiry) <= now;
    })
    .map(({ key }) => key);
  if (expired.length > 0) await archive.delete(expired);

  const page = await database
    .prepare(`SELECT proof_id, expires_at FROM release_ingest_proof
    WHERE expires_at <= ? ORDER BY expires_at, proof_id LIMIT ?`)
    .bind(now, CLEANUP_LIMIT)
    .all<{ proof_id: string; expires_at: number }>();
  for (const { proof_id: proofId, expires_at: expiresAt } of page.results) {
    const key = proofObjectKey(proofId, expiresAt);
    await archive.delete([key, `${key}.staging`]);
    await coordination.getByName(proofId).expire();
    await database
      .prepare("DELETE FROM release_ingest_proof WHERE proof_id = ? AND expires_at = ?")
      .bind(proofId, expiresAt)
      .run();
  }
}
