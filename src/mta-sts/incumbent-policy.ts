import { defaultFetch } from "../shared/fetcher";
import { guardedPublicHttpsFetch, parsePublicHttpsUrl } from "../shared/outbound-url";
import type { Resolver } from "../shared/resolver";

export const MAX_MTA_STS_AGE_SECONDS = 31_557_600;
export const MTA_STS_POLICY_FETCH_TIMEOUT_MS = 10_000;
export const MAX_MTA_STS_POLICY_BODY_BYTES = 65_536;

export interface ParsedMtaStsPolicy {
  readonly mode: "enforce" | "testing" | "none";
  readonly mxPatterns: readonly string[];
  readonly maxAge: number;
}

const RFC_WSP = "[ \\t]";
const DOMAIN_LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const DOMAIN = `${DOMAIN_LABEL}(?:\\.${DOMAIN_LABEL})*`;
// RFC 3629 UTF8-2/3/4 encode Unicode scalar values, never isolated surrogates.
const STS_POLICY_VCHAR = "[!-~\\u0080-\\uD7FF\\uE000-\\u{10FFFF}]";
const STS_POLICY_EXTENSION_VALUE = `${STS_POLICY_VCHAR}(?:(?: |${STS_POLICY_VCHAR})*${STS_POLICY_VCHAR})?`;
const STS_POLICY_FIELD =
  `(?:version:${RFC_WSP}*STSv1|` +
  `mode:${RFC_WSP}*(?:testing|enforce|none)|` +
  `mx:${RFC_WSP}*(?:\\*\\.)?${DOMAIN}|` +
  `max_age:${RFC_WSP}*\\d{1,10}|` +
  `(?!version:|mode:|mx:|max_age:)[A-Za-z0-9][A-Za-z0-9_.-]{0,31}:${RFC_WSP}*${STS_POLICY_EXTENSION_VALUE})`;
const STS_POLICY_RECORD = new RegExp(
  `^${STS_POLICY_FIELD}${RFC_WSP}*(?:(?:\\r\\n|\\n)${STS_POLICY_FIELD}${RFC_WSP}*)*(?:\\r\\n|\\n)?$`,
  "u",
);
const RAW_MX_PATTERN = new RegExp(`^(?:\\*\\.)?${DOMAIN}$`, "u");

export async function fetchMtaStsPolicy(
  domain: string,
  fetcher: typeof fetch = defaultFetch,
  resolver?: Resolver,
): Promise<ParsedMtaStsPolicy | null> {
  return validPolicy(await readIncumbent(domain, fetcher, resolver));
}

/** Even an excessive cache lifetime must not let initial publication replace an incumbent. */
export async function hasReadableIncumbent(
  domain: string,
  fetcher: typeof fetch,
  resolver: Resolver,
): Promise<boolean> {
  return (await readIncumbent(domain, fetcher, resolver)) !== null;
}

async function readIncumbent(
  domain: string,
  fetcher: typeof fetch,
  resolver?: Resolver,
): Promise<ParsedMtaStsPolicy | null> {
  const normalizedDomain = domain.toLowerCase();
  const policyHost = `mta-sts.${normalizedDomain}`;
  const policyPath = `/.well-known/mta-sts.txt`;
  const policyUrl = parsePublicHttpsUrl(`https://${policyHost}${policyPath}`);
  if (
    policyUrl === null ||
    policyUrl.hostname !== policyHost ||
    policyUrl.pathname !== policyPath
  ) {
    return null;
  }

  const timeout = AbortSignal.timeout(MTA_STS_POLICY_FETCH_TIMEOUT_MS);
  const fetched = await guardedPublicHttpsFetch(policyUrl, {
    fetcher,
    ...(resolver === undefined ? {} : { resolver }),
    signal: timeout,
  });
  if (!fetched.ok) {
    return null;
  }
  const { response } = fetched;
  if (response.status !== 200 || !isPlainText(response.headers.get("content-type"))) {
    return null;
  }
  let body: string | null;
  try {
    body = await readBoundedUtf8(response, MAX_MTA_STS_POLICY_BODY_BYTES, timeout);
  } catch {
    return null;
  }
  return body === null ? null : parseMtaStsPolicySyntax(body);
}

export function isPlainText(contentType: string | null): boolean {
  if (contentType === null) return false;
  const [mediaType, ...parameters] = contentType.split(";").map((part) => part.trim());
  if (mediaType?.toLowerCase() !== "text/plain") return false;
  let hasCharset = false;
  for (const parameter of parameters) {
    const name = parameter.match(/^[^=\s]+/)?.[0];
    if (name?.toLowerCase() !== "charset") continue;
    if (hasCharset) return false;
    hasCharset = true;
    const match = /^charset\s*=\s*(?:"([^"]+)"|([^"\s]+))$/i.exec(parameter);
    const charset = (match?.[1] ?? match?.[2])?.toLowerCase();
    if (charset !== "utf-8" && charset !== "us-ascii") return false;
  }
  return true;
}

export async function readBoundedUtf8(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const declaredLength = response.headers.get("content-length");
  if (
    declaredLength !== null &&
    /^\d+$/.test(declaredLength) &&
    Number(declaredLength) > maxBytes
  ) {
    return null;
  }
  const responseBody = response.body as ReadableStream<Uint8Array> | null;
  if (responseBody === null) return "";

  const reader = responseBody.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let finished = false;
  try {
    while (!finished) {
      const result = await readNextChunk(reader, signal);
      if (result.done) {
        finished = true;
        continue;
      }
      const chunk = result.value;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().then(
          () => undefined,
          () => undefined,
        );
        return null;
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
}

async function readNextChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal === undefined) return reader.read();
  if (signal.aborted) {
    throw new Error("MTA-STS policy read timed out");
  }
  let removeAbortListener = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    const abort = () => {
      reject(new Error("MTA-STS policy read timed out"));
    };
    signal.addEventListener("abort", abort, { once: true });
    removeAbortListener = () => signal.removeEventListener("abort", abort);
  });
  try {
    const result = await Promise.race([reader.read(), aborted]);
    if (signal.aborted) throw new Error("MTA-STS policy read timed out");
    return result;
  } finally {
    removeAbortListener();
    if (signal.aborted) {
      void reader.cancel().then(
        () => undefined,
        () => undefined,
      );
    }
  }
}

export function parseMtaStsPolicy(body: string): ParsedMtaStsPolicy | null {
  return validPolicy(parseMtaStsPolicySyntax(body));
}

function validPolicy(policy: ParsedMtaStsPolicy | null): ParsedMtaStsPolicy | null {
  return policy && policy.maxAge <= MAX_MTA_STS_AGE_SECONDS ? policy : null;
}

/** Preserves overlong max_age for assessment diagnostics, not for policy acceptance. */
export function parseMtaStsPolicySyntax(body: string): ParsedMtaStsPolicy | null {
  // Validate the entire preserved body before splitting, stripping WSP or case folding.
  if (!STS_POLICY_RECORD.test(body)) return null;
  const lines = body.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const fields: [string, string][] = [];
  for (const line of lines) {
    const separator = line.indexOf(":");
    if (separator <= 0) return null;
    const name = stripRfcWsp(line.slice(0, separator));
    const value = stripRfcWsp(line.slice(separator + 1));
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(name) || value === "") {
      return null;
    }
    fields.push([name, value]);
  }
  const first = (name: string) => fields.find(([field]) => field === name)?.[1];
  if (first("version") !== "STSv1") return null;
  const mode = first("mode");
  if (mode !== "enforce" && mode !== "testing" && mode !== "none") return null;
  const maxAgeText = first("max_age");
  if (maxAgeText === undefined || !/^\d{1,10}$/.test(maxAgeText)) return null;
  const maxAge = Number(maxAgeText);
  if (!Number.isSafeInteger(maxAge) || maxAge < 0) return null;
  const mxPatterns = fields
    .filter(([field]) => field === "mx")
    .map(([, pattern]) => normalizeMxPattern(pattern));
  if (mxPatterns.some((pattern) => pattern === null)) return null;
  const validMxPatterns = mxPatterns.filter((pattern): pattern is string => pattern !== null);
  if (mode !== "none" && validMxPatterns.length === 0) return null;
  return { mode, mxPatterns: validMxPatterns, maxAge };
}

function stripRfcWsp(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value.charCodeAt(start) === 0x20 || value.charCodeAt(start) === 0x09)) {
    start += 1;
  }
  while (
    end > start &&
    (value.charCodeAt(end - 1) === 0x20 || value.charCodeAt(end - 1) === 0x09)
  ) {
    end -= 1;
  }
  return value.slice(start, end);
}

/** RFC 8461 section 3.1 specifies a literal prefix for multiple TXT answers only. */
export function discoveryCandidates(records: readonly string[]): string[] {
  return records.filter((record) =>
    records.length > 1 ? record.startsWith("v=STSv1;") : /^v=STSv1[ \t]*;/u.test(record),
  );
}

/** Validate every field, retaining the first id when repeated. */
export function parseDiscoveryPolicyId(record: string): string | null {
  const fields = record.split(";");
  if (!/^v=STSv1[ \t]*$/u.test(fields[0] ?? "")) return null;
  let policyId: string | null = null;
  for (let index = 1; index < fields.length; index += 1) {
    const field = stripRfcWsp(fields[index] ?? "");
    if (field === "" && index === fields.length - 1) continue;
    const separator = field.indexOf("=");
    const name = field.slice(0, separator);
    const value = field.slice(separator + 1);
    if (
      separator <= 0 ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/u.test(name) ||
      !/^[\x21-\x3A\x3C\x3E-\x7E]+$/u.test(value)
    )
      return null;
    if (name !== "id") continue;
    if (!/^[A-Za-z0-9]{1,32}$/u.test(value)) return null;
    policyId ??= value;
  }
  return policyId;
}

export function sameNormalizedMxSet(left: readonly string[], right: readonly string[]): boolean {
  const normalize = (values: readonly string[]) =>
    [...new Set(values.map((value) => value.toLowerCase().replace(/\.$/u, "")))].sort();
  const normalizedLeft = normalize(left);
  const normalizedRight = normalize(right);
  return (
    normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((value, index) => value === normalizedRight[index])
  );
}

export function matchesMx(pattern: string, host: string): boolean {
  if (!pattern.startsWith("*.")) return host === pattern;
  const suffix = pattern.slice(2);
  return host.endsWith(`.${suffix}`) && host.split(".").length === suffix.split(".").length + 1;
}

function normalizeMxPattern(value: string): string | null {
  if (!RAW_MX_PATTERN.test(value)) return null;
  const domainLength = value.length - (value.startsWith("*.") ? 2 : 0);
  if (domainLength > 253) return null;
  return value.toLowerCase();
}
