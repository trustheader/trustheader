// One R2 list, at most 16 indexed D1 probes and 16 deletes plus two KV calls
// stay below the 50-subrequest Free limit in doc-0005, leaving room for other
// daily maintenance. Serial calls stay below the six-connection cap.
export const EXPORT_PAYLOAD_SWEEP_LIMIT = 16;
// Rows are committed before upload. This day is defence against clock skew and
// an in-flight read of a recently replaced object, not a reachability heuristic.
export const EXPORT_PAYLOAD_SWEEP_GRACE_MS = 24 * 60 * 60 * 1_000;
const CURSOR_KEY = "maintenance:export-payload-sweep:cursor:v1";

export interface ExportPayloadSweepResult {
  listed: number;
  referenced: number;
  tooYoung: number;
  deleted: number;
  failed: number;
}

export async function sweepUnreachableExportPayloads(input: {
  archive: R2Bucket;
  database: D1Database;
  cache: KVNamespace;
  now: Date;
}): Promise<ExportPayloadSweepResult> {
  const result: ExportPayloadSweepResult = {
    listed: 0,
    referenced: 0,
    tooYoung: 0,
    deleted: 0,
    failed: 0,
  };
  let cursor: string | null;
  try {
    cursor = await input.cache.get(CURSOR_KEY, "text");
  } catch {
    return { ...result, failed: 1 };
  }
  let page: R2Objects;
  try {
    page = await input.archive.list({
      prefix: "exports/",
      limit: EXPORT_PAYLOAD_SWEEP_LIMIT,
      ...(cursor === null ? {} : { cursor }),
    });
  } catch {
    return { ...result, failed: 1 };
  }
  for (const object of page.objects.slice(0, EXPORT_PAYLOAD_SWEEP_LIMIT)) {
    result.listed += 1;
    if (!isExportPayloadKey(object.key)) continue;
    const uploaded = object.uploaded.getTime();
    if (
      !Number.isFinite(uploaded) ||
      input.now.getTime() - uploaded < EXPORT_PAYLOAD_SWEEP_GRACE_MS
    ) {
      result.tooYoung += 1;
      continue;
    }
    let reference: unknown;
    try {
      // Key-leading index makes this one bounded lookup regardless of tenant count.
      // A row in ANY tenant, pending or complete, protects the exact key.
      reference = await input.database
        .prepare("SELECT 1 AS present FROM export_artifact WHERE r2_key = ?1 LIMIT 1")
        .bind(object.key)
        .first();
    } catch {
      result.failed += 1;
      continue;
    }
    if (reference !== null) {
      result.referenced += 1;
      continue;
    }
    try {
      await input.archive.delete(object.key);
      result.deleted += 1;
    } catch {
      result.failed += 1;
    }
  }
  // A failure must not advance past the failed object. Repeating this small
  // page is safe; after recovery the cursor advances on the next run.
  if (result.failed === 0) {
    try {
      if (page.truncated && page.cursor !== undefined) {
        await input.cache.put(CURSOR_KEY, page.cursor);
      } else {
        await input.cache.delete(CURSOR_KEY);
      }
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

function isExportPayloadKey(key: string): boolean {
  const parts = key.split("/");
  if (parts.length !== 6 || parts[0] !== "exports") return false;
  if (parts.slice(1, 5).some((part) => part.length === 0 || !validEncodedPart(part))) return false;
  return /^(technical|stakeholder|csv|json)-[a-f0-9]{64}$/u.test(parts[5] ?? "");
}

function validEncodedPart(part: string): boolean {
  try {
    const decoded = decodeURIComponent(part);
    return decoded.length > 0 && encodeURIComponent(decoded) === part;
  } catch {
    return false;
  }
}
