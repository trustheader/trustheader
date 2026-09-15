import { request as httpsRequest } from "node:https";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const RESPONSE_BODY_EVIDENCE_LIMIT = 4096;
const REQUEST_TIMEOUT_MS = 10_000;

export const CLIENT_SIGNATURES = Object.freeze([
  { identity: "python-urllib", userAgent: "Python-urllib/3.12" },
  { identity: "libwww-perl", userAgent: "libwww-perl/6.0" },
  { identity: "absent-user-agent", userAgent: null },
  { identity: "go-http-client", userAgent: "Go-http-client/1.1" },
  {
    identity: "browser",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  },
]);

const REQUEST_PATHS = Object.freeze([{ path: "/.well-known/mta-sts.txt" }, { path: "/v1/tls" }]);

export function parseHostnameArguments(arguments_) {
  if (arguments_.length !== 1) throw new Error("Expected exactly one hostname.");

  const candidate = arguments_[0];
  if (
    !candidate ||
    /[\s/:?#@]/u.test(candidate) ||
    candidate.startsWith(".") ||
    candidate.endsWith(".")
  ) {
    throw new Error("Expected a hostname without a scheme, port, or path.");
  }

  try {
    const parsed = new URL(`https://${candidate}`);
    if (parsed.hostname !== candidate.toLowerCase()) throw new Error("Hostname was normalized.");
    return parsed.hostname;
  } catch {
    throw new Error("Expected a valid hostname.");
  }
}

export async function checkMtaStsReachability(
  hostname,
  { request: requestImplementation = requestOverHttps, timeoutMs = REQUEST_TIMEOUT_MS } = {},
) {
  const results = [];

  for (const signature of CLIENT_SIGNATURES) {
    for (const request of REQUEST_PATHS) {
      const headers = {};
      if (signature.userAgent !== null) headers["user-agent"] = signature.userAgent;

      try {
        const response = await requestWithDeadline(
          requestImplementation,
          `https://${hostname}${request.path}`,
          { method: "GET", headers },
          timeoutMs,
        );
        const outcome = classifyResponse(request.path, response);
        results.push({
          hostname,
          path: request.path,
          signature: signature.identity,
          status: response.status,
          ...outcome,
        });
      } catch (error) {
        results.push({
          hostname,
          path: request.path,
          signature: signature.identity,
          status: null,
          classification: "request-error",
          evidence: error instanceof Error ? error.name : "request-error",
        });
      }
    }
  }

  return {
    ok: results.every(({ classification }) => classification === "worker-response"),
    results,
  };
}

async function requestWithDeadline(requestImplementation, url, options, timeoutMs) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      requestImplementation(url, { ...options, signal: controller.signal }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("Request timed out."));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function renderTabularResults(results) {
  return [
    "hostname\tpath\tsignature\tstatus\tclassification\tevidence",
    ...results.map(({ hostname, path, signature, status, classification, evidence }) =>
      [hostname, path, signature, status ?? "", classification, evidence].join("\t"),
    ),
  ].join("\n");
}

function classifyResponse(path, response) {
  if (response.status === 403 && isCloudflareError1010(response.bodyPrefix)) {
    return { classification: "edge-rejection", evidence: "cloudflare-error-1010" };
  }
  if (
    path === "/.well-known/mta-sts.txt" &&
    response.status === 200 &&
    /^version:\s*STSv1\r?$/imu.test(response.bodyPrefix) &&
    /^text\/plain(?:;|$)/iu.test(response.headers["content-type"] ?? "")
  ) {
    return { classification: "worker-response", evidence: "mta-sts-policy" };
  }
  if (
    path === "/v1/tls" &&
    response.status === 405 &&
    /^POST$/iu.test(response.headers.allow ?? "") &&
    /^no-store$/iu.test(response.headers["cache-control"] ?? "")
  ) {
    return { classification: "worker-response", evidence: "tlsrpt-method-contract" };
  }
  return { classification: "unexpected-response", evidence: "unexpected-status" };
}

function isCloudflareError1010(bodyPrefix) {
  return /\berror\s*(?:code\s*)?1010\b|\bcf-error-code\b[\s\S]{0,256}?\b1010\b/iu.test(bodyPrefix);
}

function requestOverHttps(url, options) {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      url,
      { method: options.method, headers: options.headers, signal: options.signal },
      (response) => {
        const decoder = new TextDecoder();
        let bodyPrefix = "";
        let settled = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          resolve({
            status: response.statusCode ?? 0,
            headers: Object.fromEntries(
              Object.entries(response.headers).flatMap(([name, value]) =>
                value === undefined
                  ? []
                  : [[name, Array.isArray(value) ? value.join(", ") : value]],
              ),
            ),
            bodyPrefix: bodyPrefix.slice(0, RESPONSE_BODY_EVIDENCE_LIMIT),
          });
        };

        response.on("data", (chunk) => {
          if (bodyPrefix.length < RESPONSE_BODY_EVIDENCE_LIMIT) {
            bodyPrefix += decoder.decode(chunk, { stream: true });
          }
          if (bodyPrefix.length >= RESPONSE_BODY_EVIDENCE_LIMIT) {
            response.destroy();
          }
        });
        response.once("end", settle);
        response.once("close", settle);
        response.once("error", reject);
      },
    );
    request.once("error", reject);
    request.end();
  });
}

async function main() {
  try {
    const [, , ...cliArguments] = process.argv;
    const hostname = parseHostnameArguments(cliArguments);
    const report = await checkMtaStsReachability(hostname);
    console.log(renderTabularResults(report.results));
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Unable to check hostname.");
    console.error("Usage: node scripts/mta-sts-reachability.mjs <hostname>");
    process.exitCode = 2;
  }
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  await main();
}
