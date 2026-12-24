import { describe, expect, it } from "vitest";

import { handlePublicRequest } from "../../src/workers/public";

interface HostedRow {
  readonly tenant_id: string;
  readonly domain: string;
  readonly logo_key: string | null;
  readonly certificate_key: string | null;
  readonly logo_sha256: string | null;
  readonly certificate_sha256: string | null;
}

describe("public hosted BIMI assets", () => {
  const complete: HostedRow = {
    tenant_id: "tenant-a",
    domain: "example.invalid",
    logo_key: "hosted-bimi/tenant-a/example.invalid/logo.svg",
    certificate_key: "hosted-bimi/tenant-a/example.invalid/certificate.pem",
    logo_sha256: "logo-digest",
    certificate_sha256: "certificate-digest",
  };

  it("serves complete logo and certificate pairs with bounded public headers", async () => {
    const environment = publicEnvironment([complete], {
      [complete.logo_key ?? ""]: "<svg/>",
      [complete.certificate_key ?? ""]: "certificate",
    });
    const logo = await handlePublicRequest(
      new Request("https://mta-sts.example.invalid/bimi/example.invalid/logo.svg", {
        headers: { "x-correlation-id": "11111111-1111-4111-8111-111111111111" },
      }),
      environment,
    );
    const certificate = await handlePublicRequest(
      new Request("https://mta-sts.example.invalid/bimi/example.invalid/certificate.pem"),
      environment,
    );

    expect(logo.status).toBe(200);
    expect(logo.headers.get("content-type")).toBe("image/svg+xml");
    expect(logo.headers.get("cache-control")).toBe("public, max-age=300");
    expect(logo.headers.get("etag")).toBe('"proof"');
    expect(logo.headers.get("x-content-type-options")).toBe("nosniff");
    expect(logo.headers.get("content-security-policy")).toBe(
      "default-src 'none'; base-uri 'none'; form-action 'none'; sandbox",
    );
    expect(logo.headers.get("x-correlation-id")).toBe("11111111-1111-4111-8111-111111111111");
    await expect(logo.text()).resolves.toBe("<svg/>");
    expect(certificate.status).toBe(200);
    expect(certificate.headers.get("content-type")).toBe("application/pem-certificate-chain");
    await expect(certificate.text()).resolves.toBe("certificate");
  });

  it("returns headers without a body to HEAD and rejects unsupported methods", async () => {
    const environment = publicEnvironment([complete], {
      [complete.logo_key ?? ""]: "<svg/>",
      [complete.certificate_key ?? ""]: "certificate",
    });
    const head = await handlePublicRequest(
      new Request("https://mta-sts.example.invalid/bimi/example.invalid/logo.svg", {
        method: "HEAD",
      }),
      environment,
    );
    const post = await handlePublicRequest(
      new Request("https://mta-sts.example.invalid/bimi/example.invalid/logo.svg", {
        method: "POST",
      }),
      environment,
    );

    expect(head.status).toBe(200);
    await expect(head.text()).resolves.toBe("");
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });

  it("fails closed for missing bindings, incomplete or ambiguous ownership, and missing objects", async () => {
    const request = new Request("https://mta-sts.example.invalid/bimi/example.invalid/logo.svg");
    const missingBinding = await handlePublicRequest(request.clone());
    const incomplete = await handlePublicRequest(
      request.clone(),
      publicEnvironment([{ ...complete, certificate_key: null }], {}),
    );
    const ambiguous = await handlePublicRequest(
      request.clone(),
      publicEnvironment([complete, { ...complete, tenant_id: "tenant-b" }], {}),
    );
    const missingObject = await handlePublicRequest(
      request.clone(),
      publicEnvironment([complete], {}),
    );

    expect(missingBinding.status).toBe(503);
    expect(incomplete.status).toBe(404);
    expect(ambiguous.status).toBe(404);
    expect(missingObject.status).toBe(404);
  });

  it("does not revive the legacy mark path or claim unrelated BIMI paths", async () => {
    const environment = publicEnvironment([complete], {});
    const legacy = await handlePublicRequest(
      new Request("https://mta-sts.example.invalid/bimi/example.invalid/mark.pem"),
      environment,
    );
    const unrelated = await handlePublicRequest(
      new Request("https://mta-sts.example.invalid/bimi/example.invalid/other"),
      environment,
    );

    expect(legacy.status).toBe(404);
    expect(unrelated.status).toBe(404);
  });
});

function publicEnvironment(rows: readonly HostedRow[], objects: Readonly<Record<string, string>>) {
  const environment: NonNullable<Parameters<typeof handlePublicRequest>[1]> = {
    ARCHIVE: {
      put: () => Promise.resolve(),
      get: () => Promise.resolve(null),
      delete: () => Promise.resolve(),
    } as never,
    DB: {
      prepare() {
        let domain: unknown;
        return {
          bind(value: unknown) {
            domain = value;
            return this;
          },
          all() {
            return Promise.resolve({ results: rows.filter((row) => row.domain === domain) });
          },
        };
      },
    } as never,
    HOSTED_ASSETS: {
      get(key: string) {
        const value = objects[key];
        return Promise.resolve(
          value === undefined
            ? null
            : {
                body: new TextEncoder().encode(value),
                httpEtag: '"proof"',
              },
        );
      },
    } as never,
    DEFAULT_TENANT_ID: "default",
    INGEST_QUEUE: { send: () => Promise.resolve() } as never,
    MAX_RAW_REPORT_BYTES: "64",
    TLSRPT_RATE_LIMITER: { limit: () => Promise.resolve({ success: true }) },
  };
  return environment;
}
