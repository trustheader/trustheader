import {
  concatBytes,
  DecodeError,
  detectFormat,
  DEFAULT_MAX_COMPRESSED_BYTES,
  unwrapPayload,
  type UnwrappedPayload,
} from "../../ingest/decode";

export type ArchivedTlsRptPayload =
  | { readonly kind: "direct"; readonly payload: UnwrappedPayload }
  | { readonly kind: "mime"; readonly bytes: Uint8Array };

/**
 * HTTPS TLS-RPT archives contain the request body, while email archives
 * contain a full MIME message. Peek only after a bounded read, then send the
 * MIME shape back through the existing attachment decoder.
 */
export async function readArchivedTlsRptPayload(
  body: ReadableStream<Uint8Array>,
  maxDecompressedBytes: number,
): Promise<ArchivedTlsRptPayload> {
  const bytes = await readBounded(body, DEFAULT_MAX_COMPRESSED_BYTES);
  const format = detectFormat(bytes);
  if (format !== "json" && format !== "gzip") {
    return { kind: "mime", bytes };
  }

  const payloads = await unwrapPayload(bytes, { maxDecompressedBytes });
  const payload = payloads[0];
  if (payloads.length !== 1 || payload?.format !== "json") {
    throw new DecodeError(
      "HTTPS TLS-RPT archive must contain exactly one JSON report",
      "unsupported-compression",
    );
  }
  return { kind: "direct", payload };
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        throw new DecodeError(
          `archived TLS-RPT input exceeds ${String(maxBytes)} bytes`,
          "compressed-size-exceeded",
        );
      }
      chunks.push(new Uint8Array(next.value));
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks);
}
