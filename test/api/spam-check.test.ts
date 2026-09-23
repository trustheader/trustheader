import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import {
  handle,
  MAX_SPAM_CHECK_BYTES,
  POSTMARK_SPAMCHECK_URL,
  parseSpamCheckResult,
  type SpamCheckDependencies,
} from "../../src/api/modules/spam-check";
import { routeApiV1Request } from "../../src/api/routes";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
  ACCESS_ADMIN_IDENTITIES: "operator@example.invalid",
  DB: {
    prepare() {
      throw new Error("Configured admin resolution must not query D1");
    },
  },
};

interface RecordedContract {
  readonly multipart_probe: { readonly body: unknown; readonly status: number };
  readonly request_message_eml: string;
  readonly responses: {
    readonly long: { readonly body: unknown; readonly status: number };
    readonly short: { readonly body: unknown; readonly status: number };
  };
}

const recordedContract = JSON.parse(
  readFileSync("test/fixtures/spam-check/recorded-contract.json", "utf8"),
) as RecordedContract;
const upstreamResult = recordedContract.responses.long.body;

describe("spam-check API module", () => {
  it("forwards one operator-submitted raw message and returns the validated result", async () => {
    const upstream = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify(upstreamResult), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const context = dependencies({ spamCheck: { fetch: upstream } });
    const raw = recordedContract.request_message_eml;

    const response = await handle(request(raw), context);

    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: {
        score: 0.8,
        rules: [
          {
            name: "NO_RELAYS",
            score: 0,
            description: "Informational: message was not relayed via SMTP",
          },
          {
            name: "DKIM_ADSP_NXDOMAIN",
            score: 0.8,
            description: "No valid author signature and domain not in DNS",
          },
          {
            name: "NO_RECEIVED",
            score: 0,
            description: "Informational: message has no Received headers",
          },
        ],
        report: expect.stringContaining("DKIM_ADSP_NXDOMAIN"),
      },
    });
    expect(upstream).toHaveBeenCalledTimes(1);
    const [endpoint, init] = upstream.mock.calls[0] as unknown as [string, RequestInit];
    expect(endpoint).toBe(POSTMARK_SPAMCHECK_URL);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(String(init.body))).toEqual({ email: raw, options: "long" });
  });

  it("survives the combined authentication, authorization, and module dispatcher", async () => {
    const upstream = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify(upstreamResult), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const response = await routeApiV1Request(
      request("From: sender@example.invalid\r\n\r\nHello"),
      dependencies({ spamCheck: { fetch: upstream } }),
    );

    expect(response.status).toBe(200);
    expect(upstream).toHaveBeenCalledOnce();
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      data: { score: 0.8, report: expect.stringContaining("NO_RELAYS") },
    });
  });

  it("does not call Postmark when authentication or input validation fails", async () => {
    const upstream = vi.fn(() => Promise.resolve(new Response(JSON.stringify(upstreamResult))));
    const context = dependencies({ spamCheck: { fetch: upstream } });

    const unauthenticated = await handle(
      new Request("https://dashboard.example.invalid/api/v1/spam-check", {
        method: "POST",
        body: "message",
        headers: { "content-type": "message/rfc822" },
      }),
      context,
    );
    const empty = await handle(request(undefined), context);
    const extraQuery = await handle(
      request("message", "/api/v1/spam-check?unexpected=true"),
      context,
    );

    expect(unauthenticated?.status).toBe(401);
    expect(empty?.status).toBe(400);
    expect(extraQuery?.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("reports upstream rate limiting without manufacturing a result", async () => {
    const upstream = vi.fn(() =>
      Promise.resolve(new Response("busy", { status: 429, headers: { "retry-after": "30" } })),
    );
    const response = await handle(
      request("message"),
      dependencies({ spamCheck: { fetch: upstream } }),
    );

    expect(response?.status).toBe(429);
    expect(response?.headers.get("retry-after")).toBe("30");
    await expect(response?.json()).resolves.toMatchObject({
      status: "error",
      error: { code: "rate-limit-exceeded" },
    });
  });

  it("reports upstream failures, network failures, and malformed success bodies honestly", async () => {
    const statuses = [
      vi.fn(() => Promise.resolve(new Response(null, { status: 302 }))),
      vi.fn(() => Promise.resolve(new Response("failed", { status: 503 }))),
      vi.fn(() => Promise.reject(new Error("network unavailable"))),
      vi.fn(() => Promise.resolve(new Response(JSON.stringify({ success: true, score: 1 })))),
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(recordedContract.multipart_probe.body), {
            status: recordedContract.multipart_probe.status,
          }),
        ),
      ),
    ];

    for (const upstream of statuses) {
      const response = await handle(
        request("message"),
        dependencies({ spamCheck: { fetch: upstream } }),
      );
      expect(response?.status).toBe(502);
      await expect(response?.json()).resolves.toMatchObject({
        status: "error",
        error: { code: "internal-error" },
      });
    }
  });

  it("rejects an upload over the bounded message ceiling before contacting Postmark", async () => {
    const upstream = vi.fn(() => Promise.resolve(new Response(JSON.stringify(upstreamResult))));
    const response = await handle(
      request(new Uint8Array(MAX_SPAM_CHECK_BYTES + 1)),
      dependencies({ spamCheck: { fetch: upstream } }),
    );

    expect(response?.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects invalid UTF-8 before contacting Postmark", async () => {
    const upstream = vi.fn(() => Promise.resolve(new Response(JSON.stringify(upstreamResult))));
    const response = await handle(
      request(new Uint8Array([0xc3, 0x28])),
      dependencies({ spamCheck: { fetch: upstream } }),
    );

    expect(response?.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("parseSpamCheckResult", () => {
  it("parses the recorded long response with numeric scores and report-derived names", () => {
    expect(parseSpamCheckResult(upstreamResult)).toMatchObject({
      score: 0.8,
      rules: [
        { name: "NO_RELAYS", score: -0 },
        { name: "DKIM_ADSP_NXDOMAIN", score: 0.8 },
        { name: "NO_RECEIVED", score: -0 },
      ],
    });
  });

  it("returns null names when report matching is absent or ambiguous", () => {
    expect(
      parseSpamCheckResult({
        success: true,
        score: "1.0",
        rules: [{ score: "1.0", description: "No matching report row" }],
        report: " 1.0 OTHER_RULE A different description",
      }),
    ).toMatchObject({ rules: [{ name: null }] });

    expect(
      parseSpamCheckResult({
        success: true,
        score: "2.0",
        rules: [
          { score: "1.0", description: "Duplicated description" },
          { score: "1.0", description: "Duplicated description" },
        ],
        report: " 1.0 FIRST_RULE Duplicated description\n 1.0 SECOND_RULE Duplicated description",
      }),
    ).toMatchObject({ rules: [{ name: null }, { name: null }] });
  });

  it("accepts finite numeric scores as numbers", () => {
    expect(
      parseSpamCheckResult({
        success: true,
        score: 0,
        rules: [{ score: 0, description: "Numeric zero" }],
        report: "-0.0 NUMERIC_ZERO Numeric zero",
      }),
    ).toEqual({
      score: 0,
      rules: [{ name: "NUMERIC_ZERO", score: 0, description: "Numeric zero" }],
      report: "-0.0 NUMERIC_ZERO Numeric zero",
    });
  });

  it("rejects an incomplete or non-success payload", () => {
    expect(parseSpamCheckResult({ success: false, score: 0, rules: [], report: "" })).toBeNull();
    expect(parseSpamCheckResult({ success: true, score: 0, rules: [], report: 42 })).toBeNull();
    expect(
      parseSpamCheckResult({
        success: true,
        score: 0,
        rules: [{ description: "RULE" }],
        report: "",
      }),
    ).toBeNull();
    expect(
      parseSpamCheckResult({ success: true, score: "Infinity", rules: [], report: "" }),
    ).toBeNull();
    expect(
      parseSpamCheckResult({
        success: true,
        score: 0,
        rules: [{ score: "NaN", description: "Invalid score" }],
        report: "",
      }),
    ).toBeNull();
  });
});

function request(
  body: BodyInit | undefined,
  path = "/api/v1/spam-check",
  method = "POST",
): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    ...(body === undefined ? {} : { body }),
    headers: {
      "cf-access-jwt-assertion": "synthetic-access-token",
      ...(body === undefined ? {} : { "content-type": "message/rfc822" }),
    },
  });
}

function dependencies(overrides: Partial<SpamCheckDependencies> = {}): SpamCheckDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() =>
        Promise.resolve({ sub: "operator", email: "operator@example.invalid" }),
      ),
    },
    tenantId: "tenant-a",
    reports: {
      listReports: () => Promise.resolve([]),
      findReport: () => Promise.resolve(null),
    },
    ...overrides,
  } as SpamCheckDependencies;
}
