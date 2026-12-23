/**
 * Read a stream into memory, holding no more than `maxBytes` of it plus the chunk that crossed the
 * line. Returns null when the stream is longer. A stream that fails, or yields something other than
 * bytes, rejects. Whatever happens the stream is unlocked, and one not read to its end is cancelled,
 * so the sender is told to stop.
 */
export async function readBoundedBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error("Body ceiling is invalid.");
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let ended = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        ended = true;
        break;
      }
      const value: unknown = chunk.value;
      if (!(value instanceof Uint8Array)) throw new Error("Body returned a non-binary chunk.");
      total += value.byteLength;
      if (total > maxBytes) return null;
      chunks.push(value);
    }
  } finally {
    // Cancelling a failed stream rejects with the failure, which must not replace the outcome.
    if (!ended) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Read a response body without trusting Content-Length. Unknown-length
 * upstream bodies are streamed and stopped as soon as the byte ceiling is
 * crossed, so a provider cannot force the Worker to buffer an unbounded body.
 */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  exceededMessage: string,
): Promise<string> {
  const declaredLength = response.headers.get("content-length");
  if (
    declaredLength !== null &&
    /^\d+$/u.test(declaredLength) &&
    Number(declaredLength) > maxBytes
  ) {
    throw new Error(exceededMessage);
  }
  if (response.body === null) return "";
  const bytes = await readBoundedBytes(response.body, maxBytes);
  if (bytes === null) throw new Error(exceededMessage);
  return new TextDecoder().decode(bytes);
}
