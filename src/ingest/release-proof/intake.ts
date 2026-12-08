import {
  type ArchiveBucket,
  archiveRaw,
  type FixedLengthStreamFactory,
} from "../../storage/archive";
import {
  encodeProofText,
  isLiveExpiry,
  type ProofPointer,
  PROOF_DIGEST,
  PROOF_ID,
  PROOF_KIND,
  PROOF_RUN,
  proofBody,
  proofObjectKey,
  sha256,
} from "./protocol";
import type { ReleaseProofNamespace } from "./state";

interface ProofAuthority {
  readonly body_sha256: string;
  readonly permit_sha256: string;
  readonly expires_at: number;
}

export interface ReleaseProofIntake {
  readonly database: D1Database;
  readonly coordination: ReleaseProofNamespace;
  readonly deploymentRunId: string | undefined;
  readonly queue: { send(message: ProofPointer): Promise<unknown> };
}

/** Reads exactly the declared, already bounded size and cancels any overrun. */
export async function readProofBytes(
  stream: ReadableStream<Uint8Array>,
  size: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const bytes = new Uint8Array(size);
  const reader = stream.getReader();
  let offset = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return offset === size ? bytes : null;
      if (part.value.byteLength > size - offset) {
        await reader.cancel();
        return null;
      }
      bytes.set(part.value, offset);
      offset += part.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function acceptReleaseProof({
  intake,
  bucket,
  permitHeader,
  body,
  rawSize,
  receivedAt,
  fixedLengthStreamFactory,
}: {
  readonly intake: ReleaseProofIntake;
  readonly bucket: ArchiveBucket;
  readonly permitHeader: string;
  readonly body: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  readonly receivedAt: string;
  readonly fixedLengthStreamFactory: FixedLengthStreamFactory | undefined;
}): Promise<number> {
  const [proofId, permit, extra] = permitHeader.split(".", 3);
  if (
    proofId === undefined ||
    !PROOF_ID.test(proofId) ||
    permit === undefined ||
    !PROOF_DIGEST.test(permit) ||
    extra !== undefined
  )
    return 400;
  const { database, coordination, deploymentRunId } = intake;
  if (deploymentRunId === undefined || !PROOF_RUN.test(deploymentRunId)) return 503;
  const authority = await database
    .prepare(`SELECT body_sha256, permit_sha256, expires_at
    FROM release_ingest_proof WHERE proof_id = ? AND deployment_run_id = ?`)
    .bind(proofId, deploymentRunId)
    .first<ProofAuthority>();
  if (
    authority === null ||
    !isLiveExpiry(authority.expires_at) ||
    !PROOF_DIGEST.test(authority.permit_sha256) ||
    !crypto.subtle.timingSafeEqual(
      encodeProofText(authority.permit_sha256),
      encodeProofText(await sha256(encodeProofText(permit))),
    )
  )
    return 403;

  const canonical = proofBody(proofId);
  const bytes = await readProofBytes(body, rawSize);
  if (
    bytes === null ||
    bytes.byteLength !== canonical.byteLength ||
    !crypto.subtle.timingSafeEqual(bytes, canonical)
  )
    return 400;
  const bodySha256 = await sha256(bytes);
  if (bodySha256 !== authority.body_sha256) return 403;
  const expiresAt = authority.expires_at;
  if (!(await coordination.getByName(proofId).burn(expiresAt))) return 403;
  if (!isLiveExpiry(expiresAt)) return 403;

  const r2Key = proofObjectKey(proofId, expiresAt);
  const archived = await archiveRaw({
    bucket,
    raw: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    reportType: "tlsrpt",
    receivedAt,
    extension: "json",
    envelopeFrom: "",
    envelopeTo: "",
    messageId: null,
    rawSize,
    keyGenerator: () => r2Key,
    stagingKey: `${r2Key}.staging`,
    ...(fixedLengthStreamFactory === undefined ? {} : { fixedLengthStreamFactory }),
  });
  if (archived.sha256 !== bodySha256 || !isLiveExpiry(expiresAt)) return 503;
  await intake.queue.send({ kind: PROOF_KIND, proofId, deploymentRunId, bodySha256, expiresAt });
  return 201;
}
