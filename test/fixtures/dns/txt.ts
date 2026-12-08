import { createResolver, type Resolver } from "../../../src/shared/resolver";

/** Emits a TXT answer to the actual wire query, preserving character-string boundaries. */
export function wireTxtAnswer(body: ArrayBuffer, chunks: readonly string[]): Response {
  const query = new Uint8Array(body);
  const strings = chunks.map((chunk) => new TextEncoder().encode(chunk));
  const length = strings.reduce((total, string) => total + 1 + string.length, 0);
  const answer = new Uint8Array(query.length + 12 + length);
  answer.set(query);
  answer[2] = 0x81;
  answer[3] = 0x80;
  answer[7] = 1;
  // Compressed owner (the question name), TXT, IN, TTL 60, length-prefixed RDATA.
  const view = new DataView(answer.buffer);
  view.setUint16(query.length, 0xc00c);
  view.setUint16(query.length + 2, 16);
  view.setUint16(query.length + 4, 1);
  view.setUint32(query.length + 6, 60);
  view.setUint16(query.length + 10, length);
  let offset = query.length + 12;
  for (const string of strings) {
    if (string.length > 255) throw new Error("DNS character-string fixture exceeds 255 bytes");
    answer[offset] = string.length;
    answer.set(string, offset + 1);
    offset += 1 + string.length;
  }
  return new Response(answer, { headers: { "content-type": "application/dns-message" } });
}

/** Returns wire for one TXT owner, leaving all other lookups to the supplied resolver. */
export function withWireTxt(
  fallback: Resolver,
  owner: string,
  chunks: readonly string[],
  responseFor: (
    query: ArrayBuffer,
    chunks: readonly string[],
  ) => Response | Promise<Response> = wireTxtAnswer,
): Resolver {
  const resolver = createResolver({
    primaryEndpoint: "https://resolver.example.invalid/dns-query",
    secondaryEndpoint: "https://secondary.example.invalid/dns-query",
    retries: 0,
    fetch(_input, init) {
      if (init?.method !== "POST" || !(init.body instanceof ArrayBuffer)) {
        throw new Error("Expected a wire DNS query");
      }
      return Promise.resolve(responseFor(init.body, chunks));
    },
  });
  return {
    query(name, type, opts) {
      return name === owner && type === "TXT"
        ? resolver.query(name, type, { ...opts, transport: "wire" })
        : fallback.query(name, type, opts);
    },
  };
}
