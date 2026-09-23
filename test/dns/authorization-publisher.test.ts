import { describe, expect, it, vi } from "vitest";

import { createAuthorizationPublisher } from "../../src/dns/authorization-publisher";

const NAME = "other.invalid._report._dmarc.reports.example.invalid";
const VALUE = "v=DMARC1;";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function listResponse(records: unknown[], page = 1, totalPages = 1): Response {
  return jsonResponse({
    success: true,
    result: records,
    result_info: { page, total_pages: totalPages },
  });
}

function deleteResponse(id: string): Response {
  return jsonResponse({
    result: { id },
    success: true,
    errors: [],
    messages: [],
  });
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
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

function bodyOf(init: RequestInit | undefined): string {
  return typeof init?.body === "string" ? init.body : "";
}

describe("external authorization publisher", () => {
  it("requires a token and a zone id", () => {
    expect(() => createAuthorizationPublisher({ apiToken: " ", zoneId: "zone" })).toThrow();
  });

  it("creates and reads the record back when it is absent", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(jsonResponse({ success: true, result: {} }))
      .mockResolvedValueOnce(listResponse([{ content: VALUE }]));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.publish(NAME, VALUE)).resolves.toEqual({
      status: "created",
    });
    expect(doFetch).toHaveBeenCalledTimes(3);
    const body: unknown = JSON.parse(bodyOf(nth(doFetch.mock.calls, 1)[1]));
    // Quoted so the provider's zone editor does not flag the semicolon as
    // ambiguous. The wire representation is identical either way.
    expect(body).toMatchObject({
      type: "TXT",
      name: NAME,
      content: `"${VALUE}"`,
    });
    expect(urlOf(nth(doFetch.mock.calls, 2)[0])).toContain(
      `/zones/zone/dns_records?type=TXT&name=${encodeURIComponent(NAME)}`,
    );
  });

  it("accepts an empty zero-page lookup before creating a record", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([], 1, 0))
      .mockResolvedValueOnce(jsonResponse({ success: true, result: {} }))
      .mockResolvedValueOnce(listResponse([{ content: VALUE }]));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.publish(NAME, VALUE)).resolves.toEqual({ status: "created" });
    expect(doFetch).toHaveBeenCalledTimes(3);
  });

  it("accepts an empty zero-page lookup as already absent", async () => {
    const doFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(listResponse([], 1, 0));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.remove(NAME, VALUE)).resolves.toEqual({ status: "already-absent" });
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it("rejects a zero-page response containing records", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([{ content: VALUE }], 1, 0));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.publish(NAME, VALUE)).resolves.toMatchObject({ status: "failed" });
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it("rejects a zero-page response after the first page", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([], 1, 2))
      .mockResolvedValueOnce(listResponse([], 2, 0));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.publish(NAME, VALUE)).resolves.toMatchObject({ status: "failed" });
    expect(doFetch).toHaveBeenCalledTimes(2);
  });

  it("is idempotent when the record already exists", async () => {
    const doFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(listResponse([{ content: VALUE }]));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.publish(NAME, VALUE)).resolves.toEqual({
      status: "already-present",
    });
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it("treats a quoted stored value as the same record", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([{ content: `"${VALUE}"` }]));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.publish(NAME, VALUE)).resolves.toEqual({
      status: "already-present",
    });
  });

  it("finds a matching record on a later lookup page without creating another", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([], 1, 2))
      .mockResolvedValueOnce(listResponse([{ content: VALUE }], 2, 2));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.publish(NAME, VALUE)).resolves.toEqual({ status: "already-present" });
    expect(doFetch).toHaveBeenCalledTimes(2);
    expect(urlOf(nth(doFetch.mock.calls, 1)[0])).toContain("page=2&per_page=100");
  });

  it("verifies a created record on a later read-back page", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(jsonResponse({ success: true, result: {} }))
      .mockResolvedValueOnce(listResponse([], 1, 2))
      .mockResolvedValueOnce(listResponse([{ content: VALUE }], 2, 2));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.publish(NAME, VALUE)).resolves.toEqual({ status: "created" });
    expect(doFetch).toHaveBeenCalledTimes(4);
  });

  it("deletes every exact content match with the observed envelope and treats absence as idempotent", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        listResponse([
          { id: "first", content: `"${VALUE}"` },
          { id: "second", content: VALUE },
          { id: "other", content: "v=DMARC1; p=none" },
        ]),
      )
      .mockResolvedValueOnce(deleteResponse("first"))
      .mockResolvedValueOnce(deleteResponse("second"));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.remove(NAME, VALUE)).resolves.toEqual({
      status: "deleted",
    });
    expect(doFetch.mock.calls).toHaveLength(3);
    expect(urlOf(nth(doFetch.mock.calls, 1)[0])).toContain("/dns_records/first");
    expect(urlOf(nth(doFetch.mock.calls, 2)[0])).toContain("/dns_records/second");

    const absent = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: vi.fn<typeof fetch>().mockResolvedValue(listResponse([])),
    });
    await expect(absent.remove(NAME, VALUE)).resolves.toEqual({
      status: "already-absent",
    });
  });

  it("deletes matching records on later pages after finishing the scan", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([{ id: "first", content: VALUE }], 1, 2))
      .mockResolvedValueOnce(listResponse([{ id: "second", content: VALUE }], 2, 2))
      .mockResolvedValueOnce(deleteResponse("first"))
      .mockResolvedValueOnce(deleteResponse("second"));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.remove(NAME, VALUE)).resolves.toEqual({ status: "deleted" });
    expect(urlOf(nth(doFetch.mock.calls, 1)[0])).toContain("page=2&per_page=100");
    expect(nth(doFetch.mock.calls, 2)[1]?.method).toBe("DELETE");
    expect(urlOf(nth(doFetch.mock.calls, 3)[0])).toContain("/dns_records/second");
  });

  it("rejects an explicit provider deletion failure", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([{ id: "first", content: VALUE }]))
      .mockResolvedValueOnce(
        jsonResponse({
          result: { id: "first" },
          success: false,
          errors: [{ code: 10000, message: "synthetic failure" }],
          messages: [],
        }),
      );
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.remove(NAME, VALUE)).resolves.toEqual({
      status: "failed",
      detail: "DNS record deletion was rejected",
    });
    expect(doFetch).toHaveBeenCalledTimes(2);
  });

  it("rejects a deletion envelope without the observed success flag", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([{ id: "first", content: VALUE }]))
      .mockResolvedValueOnce(jsonResponse({ result: { id: "first" }, errors: [], messages: [] }));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.remove(NAME, VALUE)).resolves.toEqual({
      status: "failed",
      detail: "DNS record deletion was rejected",
    });
    expect(doFetch).toHaveBeenCalledTimes(2);
  });

  it("rejects a deletion response for a different record", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([{ id: "first", content: VALUE }]))
      .mockResolvedValueOnce(deleteResponse("other"));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.remove(NAME, VALUE)).resolves.toEqual({
      status: "failed",
      detail: "DNS record deletion was rejected",
    });
  });

  it("does not delete or report absence when a later page fails", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([{ id: "first", content: VALUE }], 1, 2))
      .mockResolvedValueOnce(jsonResponse({ success: false }, 503));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.remove(NAME, VALUE)).resolves.toEqual({
      status: "failed",
      detail: "DNS record lookup returned 503",
    });
    expect(doFetch).toHaveBeenCalledTimes(2);
  });

  it("fails closed at the page limit before deleting or creating", async () => {
    const doFetch = vi.fn<typeof fetch>();
    for (let page = 1; page <= 8; page += 1) {
      doFetch.mockResolvedValueOnce(
        listResponse([{ id: `id-${String(page)}`, content: VALUE }], page, 9),
      );
    }
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.remove(NAME, VALUE)).resolves.toEqual({
      status: "failed",
      detail: "DNS record lookup exceeded the page limit",
    });
    expect(doFetch).toHaveBeenCalledTimes(8);
  });

  it("fails safely when an exact matching provider record has no usable identity", async () => {
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(listResponse([{ id: "", content: `"${VALUE}"` }])),
    });

    await expect(publisher.remove(NAME, VALUE)).resolves.toEqual({
      status: "failed",
      detail: "DNS record deletion could not identify a matching record",
    });
  });

  it("reports failure without leaking provider detail when creation is refused", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(jsonResponse({ success: false }, 403));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    const outcome = await publisher.publish(NAME, VALUE);
    expect(outcome.status).toBe("failed");
    expect(JSON.stringify(outcome)).not.toContain("token");
  });

  it("reports failure rather than throwing when the provider is unreachable", async () => {
    const doFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("network down"));
    const publisher = createAuthorizationPublisher({
      apiToken: "token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await expect(publisher.publish(NAME, VALUE)).resolves.toMatchObject({
      status: "failed",
    });
  });

  it("sends the token as a bearer credential and never in the URL", async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(jsonResponse({ success: true, result: {} }));
    const publisher = createAuthorizationPublisher({
      apiToken: "secret-token",
      zoneId: "zone",
      fetch: doFetch,
    });

    await publisher.publish(NAME, VALUE);
    for (const call of doFetch.mock.calls) {
      expect(urlOf(call[0])).not.toContain("secret-token");
      expect(headersOf(call[1]).authorization).toBe("Bearer secret-token");
    }
  });
});
