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
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error('Response body ceiling is invalid.');
  }
  const declaredLength = response.headers.get('content-length');
  if (
    declaredLength !== null &&
    /^\d+$/u.test(declaredLength) &&
    Number(declaredLength) > maxBytes
  ) {
    throw new Error(exceededMessage);
  }
  if (response.body === null) return '';

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value: unknown = chunk.value;
      if (!(value instanceof Uint8Array)) {
        throw new Error('Response body returned a non-binary chunk.');
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel(exceededMessage).catch(() => undefined);
        throw new Error(exceededMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
