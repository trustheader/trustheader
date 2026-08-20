import { defaultFetch } from '../shared/fetcher.ts';

export async function updateSourceDecision(
  sourceIp,
  patch,
  request = defaultFetch,
) {
  return sourceDecisionRequest(
    `/api/v1/sources/${encodeURIComponent(sourceIp)}`,
    { method: 'PATCH', body: JSON.stringify(patch) },
    request,
    'source',
  );
}

export async function updateSourceDecisions(
  sourceIps,
  patch,
  request = defaultFetch,
) {
  return sourceDecisionRequest(
    '/api/v1/sources/decisions',
    {
      method: 'POST',
      body: JSON.stringify({ sourceIps, ...patch }),
    },
    request,
    null,
  );
}

export async function updateSenderOnboarding(
  sourceIp,
  resolution,
  request = defaultFetch,
) {
  return sourceDecisionRequest(
    `/api/v1/sources/${encodeURIComponent(sourceIp)}/onboarding`,
    { method: 'PATCH', body: JSON.stringify(resolution) },
    request,
    'source',
  );
}

export async function fetchSourceDecisionHistory(
  sourceIp,
  limit = 100,
  request = defaultFetch,
) {
  const parameters = new globalThis.URLSearchParams({ limit: String(limit) });
  return sourceDecisionRequest(
    `/api/v1/sources/${encodeURIComponent(sourceIp)}/history?${parameters}`,
    { method: 'GET' },
    request,
    'history',
  );
}

async function sourceDecisionRequest(path, init, request, key) {
  const response = await request(path, {
    ...init,
    headers: {
      accept: 'application/json',
      ...(init.body === undefined
        ? {}
        : { 'content-type': 'application/json' }),
    },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== 'ok') {
    throw new Error(
      body?.error?.message ?? `The request failed with ${response.status}.`,
    );
  }
  if (body.data === null || typeof body.data !== 'object') {
    throw new Error('The source decision response was invalid.');
  }
  if (key === null) return body.data;
  if (!(key in body.data)) {
    throw new Error('The source decision response was invalid.');
  }
  return body.data[key];
}
