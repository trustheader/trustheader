import { validateBimiSvg } from "../../../shared/bimi-svg";
import { guardedPublicHttpsFetch } from "../../../shared/outbound-url";
import type { Resolver } from "../../../shared/resolver";
import { logoDigest } from "./certificate-parser";

const MAX_LOGO_BYTES = 32 * 1024;

export interface LogoValidation {
  readonly ok: boolean;
  readonly sha256?: string;
  readonly issue: string | null;
  readonly size: number;
}

export async function fetchAndValidateLogo(
  url: URL,
  fetcher: typeof fetch,
  resolver?: Resolver,
): Promise<LogoValidation> {
  const result = await guardedPublicHttpsFetch(url, {
    fetcher,
    ...(resolver === undefined ? {} : { resolver }),
    timeoutMs: 10_000,
  });
  if (!result.ok) {
    return invalidLogo(
      result.reason === "disallowed-destination"
        ? "Logo destination is not an allowed public HTTPS address."
        : "Logo retrieval failed.",
      0,
    );
  }
  const { response } = result;
  if ((response.status >= 300 && response.status < 400) || !response.ok) {
    return invalidLogo("Logo retrieval returned a non-success status.", 0);
  }

  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "image/svg+xml") {
    return invalidLogo("Logo content type is not image/svg+xml.", 0);
  }

  let receivedBytes: Uint8Array | null;
  try {
    receivedBytes = await readBoundedBody(response, MAX_LOGO_BYTES);
  } catch {
    return invalidLogo("Logo response body could not be read.", 0);
  }
  if (receivedBytes === null) {
    return invalidLogo("Logo exceeds the 32 KiB uncompressed limit.", 0);
  }

  let bytes = receivedBytes;
  if (receivedBytes[0] === 0x1f && receivedBytes[1] === 0x8b) {
    try {
      const compressedBody = new Response(receivedBytes).body;
      if (compressedBody === null) {
        return invalidLogo("Compressed logo has no body.", 0);
      }
      const decompressed = compressedBody.pipeThrough(new DecompressionStream("gzip"));
      const uncompressed = await readBoundedBody(new Response(decompressed), MAX_LOGO_BYTES);
      if (uncompressed === null) {
        return invalidLogo("Logo exceeds the 32 KiB uncompressed limit.", 0);
      }
      bytes = uncompressed;
    } catch {
      return invalidLogo("Compressed logo is not a valid gzip stream.", 0);
    }
  }

  const issue = validateBimiSvg(bytes);
  return issue === null
    ? { ok: true, issue: null, size: bytes.byteLength, sha256: await logoDigest(bytes) }
    : invalidLogo(issue, bytes.byteLength);
}

export async function readBoundedBody(
  response: Response,
  maximumBytes: number,
): Promise<Uint8Array | null> {
  const declaredLength = response.headers.get("content-length");
  if (
    declaredLength !== null &&
    (!/^\d+$/.test(declaredLength) || Number(declaredLength) > maximumBytes)
  ) {
    return null;
  }
  if (response.body === null) {
    return new Uint8Array();
  }

  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let finished = false;
  while (!finished) {
    const result = await reader.read();
    if (result.done) {
      finished = true;
      continue;
    }
    const { value } = result;
    size += value.byteLength;
    if (size > maximumBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function invalidLogo(issue: string, size: number): LogoValidation {
  return { ok: false, issue, size };
}
