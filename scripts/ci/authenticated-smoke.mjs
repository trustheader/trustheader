import { pathToFileURL } from "node:url";

function requiredEnvironmentValue(environment, name) {
  const value = environment[name]?.trim();
  if (value === undefined || value === "") {
    throw new Error(`Authenticated smoke requires ${name}.`);
  }
  return value;
}

function smokeUrl(environment) {
  const rawBaseUrl = requiredEnvironmentValue(environment, "E2E_BASE_URL");
  const rawAllowedOrigin = requiredEnvironmentValue(environment, "E2E_ALLOWED_ORIGIN");
  let baseUrl;
  let allowedOrigin;
  try {
    baseUrl = new URL(rawBaseUrl);
    allowedOrigin = new URL(rawAllowedOrigin);
  } catch {
    throw new Error("Authenticated smoke requires absolute HTTPS URL configuration.");
  }
  if (
    baseUrl.protocol !== "https:" ||
    baseUrl.username !== "" ||
    baseUrl.password !== "" ||
    baseUrl.pathname !== "/" ||
    baseUrl.search !== "" ||
    baseUrl.hash !== "" ||
    allowedOrigin.protocol !== "https:" ||
    allowedOrigin.username !== "" ||
    allowedOrigin.password !== "" ||
    allowedOrigin.pathname !== "/" ||
    allowedOrigin.search !== "" ||
    allowedOrigin.hash !== ""
  ) {
    throw new Error("Authenticated smoke requires HTTPS origins.");
  }
  if (baseUrl.origin !== allowedOrigin.origin) {
    throw new Error("Authenticated smoke base URL does not match the allowed origin.");
  }
  return new URL("/api/v1/domains", baseUrl).toString();
}

export async function authenticatedSmoke(environment = process.env, fetcher = globalThis.fetch) {
  const clientId = requiredEnvironmentValue(environment, "CF_ACCESS_CLIENT_ID");
  const clientSecret = requiredEnvironmentValue(environment, "CF_ACCESS_CLIENT_SECRET");
  const url = smokeUrl(environment);
  let response;
  try {
    response = await fetcher(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        "CF-Access-Client-Id": clientId,
        "CF-Access-Client-Secret": clientSecret,
      },
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error("Authenticated post-deploy smoke request failed.");
  }
  if (!response.ok) {
    throw new Error(`Authenticated post-deploy smoke failed with HTTP ${response.status}.`);
  }
  return { status: response.status };
}

async function main() {
  const result = await authenticatedSmoke();
  process.stdout.write(`Authenticated post-deploy smoke passed with HTTP ${result.status}.\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const message =
      error instanceof Error ? error.message : "Authenticated post-deploy smoke failed.";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
