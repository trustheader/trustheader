import { describe, expect, it, vi } from 'vitest';

import { createAuthorizationPublisher } from '../../src/dns/authorization-publisher';

const NAME = 'other.invalid._report._dmarc.reports.example.invalid';
const VALUE = 'v=DMARC1;';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function nth<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`no call at index ${String(index)}`);
  return item;
}

function headersOf(init: RequestInit | undefined): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

function urlOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function bodyOf(init: RequestInit | undefined): string {
  return typeof init?.body === 'string' ? init.body : '';
}

describe('external authorization publisher', () => {
  it('requires a token and a zone id', () => {
    expect(() =>
      createAuthorizationPublisher({ apiToken: ' ', zoneId: 'zone' }),
    ).toThrow();
  });

  it('creates and reads the record back when it is absent', async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, result: [] }))
      .mockResolvedValueOnce(jsonResponse({ success: true, result: {} }))
      .mockResolvedValueOnce(
        jsonResponse({ success: true, result: [{ content: VALUE }] }),
      );
    const publisher = createAuthorizationPublisher({
      apiToken: 'token',
      zoneId: 'zone',
      fetch: doFetch,
    });

    await expect(publisher.publish(NAME, VALUE)).resolves.toEqual({
      status: 'created',
    });
    expect(doFetch).toHaveBeenCalledTimes(3);
    const body: unknown = JSON.parse(bodyOf(nth(doFetch.mock.calls, 1)[1]));
    // Quoted so the provider's zone editor does not flag the semicolon as
    // ambiguous. The wire representation is identical either way.
    expect(body).toMatchObject({
      type: 'TXT',
      name: NAME,
      content: `"${VALUE}"`,
    });
    expect(urlOf(nth(doFetch.mock.calls, 2)[0])).toContain(
      `/zones/zone/dns_records?type=TXT&name=${encodeURIComponent(NAME)}`,
    );
  });

  it('is idempotent when the record already exists', async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ success: true, result: [{ content: VALUE }] }),
      );
    const publisher = createAuthorizationPublisher({
      apiToken: 'token',
      zoneId: 'zone',
      fetch: doFetch,
    });

    await expect(publisher.publish(NAME, VALUE)).resolves.toEqual({
      status: 'already-present',
    });
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it('treats a quoted stored value as the same record', async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ success: true, result: [{ content: `"${VALUE}"` }] }),
      );
    const publisher = createAuthorizationPublisher({
      apiToken: 'token',
      zoneId: 'zone',
      fetch: doFetch,
    });

    await expect(publisher.publish(NAME, VALUE)).resolves.toEqual({
      status: 'already-present',
    });
  });

  it('deletes every exact content match and treats an absent record as idempotent', async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          result: [
            { id: 'first', content: `"${VALUE}"` },
            { id: 'second', content: VALUE },
            { id: 'other', content: 'v=DMARC1; p=none' },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ success: true }))
      .mockResolvedValueOnce(jsonResponse({ success: true }));
    const publisher = createAuthorizationPublisher({
      apiToken: 'token',
      zoneId: 'zone',
      fetch: doFetch,
    });

    await expect(publisher.remove(NAME, VALUE)).resolves.toEqual({
      status: 'deleted',
    });
    expect(doFetch.mock.calls).toHaveLength(3);
    expect(urlOf(nth(doFetch.mock.calls, 1)[0])).toContain(
      '/dns_records/first',
    );
    expect(urlOf(nth(doFetch.mock.calls, 2)[0])).toContain(
      '/dns_records/second',
    );

    const absent = createAuthorizationPublisher({
      apiToken: 'token',
      zoneId: 'zone',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse({ success: true, result: [] })),
    });
    await expect(absent.remove(NAME, VALUE)).resolves.toEqual({
      status: 'already-absent',
    });
  });

  it('fails safely when an exact matching provider record has no usable identity', async () => {
    const publisher = createAuthorizationPublisher({
      apiToken: 'token',
      zoneId: 'zone',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          success: true,
          result: [{ id: '', content: `"${VALUE}"` }],
        }),
      ),
    });

    await expect(publisher.remove(NAME, VALUE)).resolves.toEqual({
      status: 'failed',
      detail: 'DNS record deletion could not identify a matching record',
    });
  });

  it('reports failure without leaking provider detail when creation is refused', async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, result: [] }))
      .mockResolvedValueOnce(jsonResponse({ success: false }, 403));
    const publisher = createAuthorizationPublisher({
      apiToken: 'token',
      zoneId: 'zone',
      fetch: doFetch,
    });

    const outcome = await publisher.publish(NAME, VALUE);
    expect(outcome.status).toBe('failed');
    expect(JSON.stringify(outcome)).not.toContain('token');
  });

  it('reports failure rather than throwing when the provider is unreachable', async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error('network down'));
    const publisher = createAuthorizationPublisher({
      apiToken: 'token',
      zoneId: 'zone',
      fetch: doFetch,
    });

    await expect(publisher.publish(NAME, VALUE)).resolves.toMatchObject({
      status: 'failed',
    });
  });

  it('sends the token as a bearer credential and never in the URL', async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, result: [] }))
      .mockResolvedValueOnce(jsonResponse({ success: true, result: {} }));
    const publisher = createAuthorizationPublisher({
      apiToken: 'secret-token',
      zoneId: 'zone',
      fetch: doFetch,
    });

    await publisher.publish(NAME, VALUE);
    for (const call of doFetch.mock.calls) {
      expect(urlOf(call[0])).not.toContain('secret-token');
      expect(headersOf(call[1]).authorization).toBe('Bearer secret-token');
    }
  });
});
