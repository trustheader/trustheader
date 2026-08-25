import type { DownloadableExportArtifact } from "./types";

const SAFE_FILENAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const CONTENT_TYPES = new Set([
  "text/markdown; charset=utf-8",
  "text/html; charset=utf-8",
  "text/csv; charset=utf-8",
  "application/json; charset=utf-8",
]);

/**
 * Root API wiring resolves the artifact through a tenant-bound store, then
 * passes it here. This helper only constructs the immutable download response.
 */
export function createExportDownloadResponse(artifact: DownloadableExportArtifact): Response {
  if (!SAFE_FILENAME.test(artifact.filename)) {
    throw new Error("export artifact filename is invalid");
  }
  if (!CONTENT_TYPES.has(artifact.contentType)) {
    throw new Error("export artifact content type is invalid");
  }
  return new Response(artifact.body, {
    status: 200,
    headers: {
      "cache-control": "no-store",
      "content-disposition": `attachment; filename="${artifact.filename}"`,
      "content-type": artifact.contentType,
      "x-content-type-options": "nosniff",
    },
  });
}
