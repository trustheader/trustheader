import { defaultFetch } from "../../shared/fetcher.ts";
import { formApiError } from "../form-validation.jsx";

export async function apiRequest(path, options = {}, request = defaultFetch) {
  const response = await request(path, {
    headers: {
      accept: "application/json",
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...options,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok")
    throw formApiError(response.status, body, `The request failed with ${response.status}.`);
  return body.data;
}

function domainPath(domain) {
  return `/api/v1/domains/${encodeURIComponent(domain)}`;
}

export function fetchDomains(request, signal = undefined) {
  return apiRequest("/api/v1/domains", { signal }, request);
}

export function fetchDomain(domain, signal, request) {
  return apiRequest(domainPath(domain), { signal }, request);
}

export function createDomain(domain, ingestMode) {
  return apiRequest("/api/v1/domains", {
    method: "POST",
    body: JSON.stringify({ domain, ingestMode }),
  });
}

export function patchDomain(domain, changes) {
  return apiRequest(domainPath(domain), { method: "PATCH", body: JSON.stringify(changes) });
}

export function deleteDomain(domain) {
  return apiRequest(domainPath(domain), { method: "DELETE" });
}

export function checkDomainDns(domain) {
  return apiRequest(`${domainPath(domain)}/verify`, { method: "POST" });
}

export function publishProviderDns(domain, request) {
  return apiRequest(`${domainPath(domain)}/provider-dns`, { method: "POST" }, request);
}

export function fetchMtastsPreview(domain, signal) {
  return apiRequest(`/api/v1/mta-sts/preview?policyDomain=${encodeURIComponent(domain)}`, {
    signal,
  });
}

export function fetchMtastsPolicy(domain, request, signal = undefined) {
  return apiRequest(`${domainPath(domain)}/mta-sts`, { signal }, request);
}

export function updateMtastsPolicy(domain, command, request) {
  return apiRequest(
    `${domainPath(domain)}/mta-sts`,
    { method: "PUT", body: JSON.stringify(command) },
    request,
  );
}

export function fetchDomainSetupJourney(domain, signal) {
  return apiRequest(`/api/v1/setup-journey?policyDomain=${encodeURIComponent(domain)}`, {
    signal,
  });
}

export function fetchLatestDomainAssessment(domain, signal) {
  return apiRequest(`/api/v1/assessments?policyDomain=${encodeURIComponent(domain)}&limit=1`, {
    signal,
  });
}
