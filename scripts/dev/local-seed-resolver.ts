const textRecords = new Map([
  [
    "example.invalid",
    '"v=spf1 ip4:192.0.2.54 include:_spf.used.example.invalid include:_spf.unused.example.invalid -all"',
  ],
  ["_spf.used.example.invalid", '"v=spf1 ip4:192.0.2.54 -all"'],
  ["_spf.unused.example.invalid", '"v=spf1 ip4:192.0.2.55 -all"'],
  ["_dmarc.example.invalid", '"v=DMARC1; p=reject; rua=mailto:reports@example.invalid"'],
  ["_dmarc.billing.example.invalid", '"v=DMARC1; p=reject"'],
  ["_dmarc.archive.example.invalid", '"v=DMARC1; p=reject"'],
  ["archive.example.invalid", '"v=spf1 -all"'],
]);

export function localSeedResolverResponse(input: RequestInfo | URL): Response | null {
  const inputUrl =
    typeof input === "string" ? input : "url" in input ? input.url : input.toString();
  const url = new URL(inputUrl);
  if (url.protocol !== "http:" || url.port !== "8791" || url.pathname !== "/dns-query") {
    return null;
  }
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return null;

  const name = (url.searchParams.get("name") ?? "").trim().toLowerCase().replace(/\.$/u, "");
  const type = localRecordType(url.searchParams.get("type"));
  return Response.json(answerFor(name, type), {
    headers: { "cache-control": "no-store", "content-type": "application/dns-json" },
  });
}

function localRecordType(value: string | null): number {
  if (value === "TXT") return 16;
  if (value === "MX") return 15;
  return Number(value);
}

function answerFor(name: string, type: number) {
  if (type === 16) {
    const record = textRecords.get(name);
    return record === undefined ? noData(name, type) : response(name, type, record);
  }
  if (type === 15 && name === "archive.example.invalid") return response(name, type, "0 .");
  return noData(name, type);
}

function response(name: string, type: number, data: string) {
  return {
    Status: 0,
    Question: [{ name, type }],
    Answer: [{ name, type, TTL: 60, data }],
  };
}

function noData(name: string, type: number) {
  return { Status: 3, Question: [{ name, type }] };
}
