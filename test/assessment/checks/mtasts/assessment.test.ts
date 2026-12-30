import { describe, expect, it, vi } from "vitest";

import mtasts from "../../../../src/assessment/checks/mtasts/assessment";
import type { DohJsonMessage, Resolver } from "../../../../src/shared/resolver";

describe("MTA-STS assessment", () => {
  it.each([
    { records: ["v=STSv1; id=policy2026;"] },
    { records: ["v=STSv1 \t; \tid=policy2026"] },
    { records: ["v=STSv1 \t; id=ignored", "v=STSv1; id=policy2026;"] },
  ])("passes a valid enforced policy for $records", async ({ records }) => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message(records.map((record) => answer(16, record))),
      "example.invalid|MX": message([
        answer(15, "10 mx1.mail.invalid."),
        answer(15, "20 mx2.mail.invalid."),
      ]),
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        policyResponse(
          ["version: STSv1", "mode: enforce", "mx: *.mail.invalid", "max_age: 604800"].join("\r\n"),
        ),
      ),
    );

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding).toMatchObject({ status: "pass" });
    expect(finding.observed).toContain("mode=enforce");
    expect(finding.observed).toContain("max_age=604800");
    expect(finding.observed).toContain("policy id=policy2026");
    expect(finding.detail).toContain("certificate");
    expect(finding.detail).toContain("mta-sts.example.invalid");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "https://mta-sts.example.invalid/.well-known/mta-sts.txt",
    );
    expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe("manual");
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("fails multiple MTA-STS discovery records without fetching", async () => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([
        answer(16, "v=STSv1; id=first;"),
        answer(16, "v=STSv1; id=second;"),
      ]),
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        policyResponse(
          ["version: STSv1", "mode: enforce", "mx: mx.example.invalid", "max_age: 604800"].join(
            "\r\n",
          ),
        ),
      ),
    );

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("exactly one");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    "v=STSv1; id=bad-id;",
    "v=STSv1; id=ok; id=bad_id!",
    "v=STSv1;\nid=ok",
    "v=STSv1; id=ok; ext=é",
  ])("rejects invalid discovery syntax: %s", async (record) => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([answer(16, record)]),
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        policyResponse(
          ["version: STSv1", "mode: enforce", "mx: mx.example.invalid", "max_age: 604800"].join(
            "\r\n",
          ),
        ),
      ),
    );

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("syntax");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("fails redirects at the policy path without following them", async () => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([answer(16, "v=STSv1; id=redirected;")]),
      "example.invalid|MX": message([answer(15, "10 mx.example.invalid.")]),
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          ["version: STSv1", "mode: enforce", "mx: mx.example.invalid", "max_age: 604800"].join(
            "\r\n",
          ),
          {
            status: 302,
            headers: {
              location: "https://elsewhere.invalid/policy",
              "content-type": "text/plain",
            },
          },
        ),
      ),
    );

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toMatch(/critical/i);
    expect(finding.detail).toContain("redirect");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "https://mta-sts.example.invalid/.well-known/mta-sts.txt",
    );
    expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe("manual");
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("reports an HTTPS rejection as a possible policy-host certificate failure", async () => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([answer(16, "v=STSv1; id=tlscheck;")]),
    });
    const fetcher = vi.fn<typeof fetch>(() => Promise.reject(new TypeError("fetch failed")));

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("certificate");
    expect(finding.detail).toContain("mta-sts.example.invalid");
  });

  it("fails the half-configured state where TXT exists but the policy is missing", async () => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([answer(16, "v=STSv1; id=missingpolicy;")]),
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          ["version: STSv1", "mode: enforce", "mx: mx.example.invalid", "max_age: 604800"].join(
            "\r\n",
          ),
          { status: 404, headers: { "content-type": "text/plain" } },
        ),
      ),
    );

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("half-configured");
    expect(finding.observed).toContain("HTTP 404");
  });

  it.each([
    "text/html",
    "text/plain; charset=utf-8; charset=iso-8859-1",
    'text/plain; charset="utf-8',
    "text/plain; charset=; charset=utf-8",
  ])("fails a policy served with %s", async (contentType) => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([answer(16, "v=STSv1; id=wrongmedia;")]),
      "example.invalid|MX": message([answer(15, "10 mx.example.invalid.")]),
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          ["version: STSv1", "mode: enforce", "mx: mx.example.invalid", "max_age: 604800"].join(
            "\r\n",
          ),
          { headers: { "content-type": contentType } },
        ),
      ),
    );

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("text/plain");
  });

  it("fails a policy body above the bounded read limit", async () => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([answer(16, "v=STSv1; id=oversized;")]),
    });
    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(policyResponse("x".repeat(65_537))));

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("65536-byte");
  });

  it("fails a policy missing the required STSv1 version field", async () => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([answer(16, "v=STSv1; id=noversion;")]),
      "example.invalid|MX": message([answer(15, "10 mx.example.invalid.")]),
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        policyResponse(["mode: enforce", "mx: mx.example.invalid", "max_age: 604800"].join("\r\n")),
      ),
    );

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("syntax");
  });

  it("warns rather than critically failing when a multi-pattern policy includes an unused MX pattern", async () => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([answer(16, "v=STSv1; id=stalemx;")]),
      "example.invalid|MX": message([answer(15, "10 live.example.invalid.")]),
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        policyResponse(
          [
            "version: STSv1",
            "mode: enforce",
            "mx: live.example.invalid",
            "mx: stale.example.invalid",
            "max_age: 604800",
          ].join("\r\n"),
        ),
      ),
    );

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("warn");
    expect(finding.detail).toContain("stale.example.invalid");
    expect(finding.detail).toContain("published MX");
  });

  it("fails when a published MX host is absent from the policy", async () => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([answer(16, "v=STSv1; id=uncoveredmx;")]),
      "example.invalid|MX": message([
        answer(15, "10 mx1.example.invalid."),
        answer(15, "20 mx2.example.invalid."),
      ]),
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        policyResponse(
          ["version: STSv1", "mode: enforce", "mx: mx1.example.invalid", "max_age: 604800"].join(
            "\r\n",
          ),
        ),
      ),
    );

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("mx2.example.invalid");
    expect(finding.detail).toContain("not covered");
  });

  it("warns that testing mode provides no delivery protection", async () => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([answer(16, "v=STSv1; id=testingmode;")]),
      "example.invalid|MX": message([answer(15, "10 mx.example.invalid.")]),
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        policyResponse(
          ["version: STSv1", "mode: testing", "mx: mx.example.invalid", "max_age: 604800"].join(
            "\r\n",
          ),
        ),
      ),
    );

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("warn");
    expect(finding.observed).toContain("mode=testing");
    expect(finding.detail).toContain("no delivery protection");
  });

  it("warns when max_age is shorter than the RFC range of weeks or greater", async () => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([answer(16, "v=STSv1; id=shortage;")]),
      "example.invalid|MX": message([answer(15, "10 mx.example.invalid.")]),
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        policyResponse(
          ["version: STSv1", "mode: enforce", "mx: mx.example.invalid", "max_age: 86400"].join(
            "\r\n",
          ),
        ),
      ),
    );

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("warn");
    expect(finding.observed).toContain("max_age=86400");
    expect(finding.detail).toContain("shorter than one week");
  });

  it("fails max_age above the RFC maximum", async () => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([answer(16, "v=STSv1; id=overlongage;")]),
      "example.invalid|MX": message([answer(15, "10 mx.example.invalid.")]),
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        policyResponse(
          ["version: STSv1", "mode: enforce", "mx: mx.example.invalid", "max_age: 31557601"].join(
            "\r\n",
          ),
        ),
      ),
    );

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("fail");
    expect(finding.observed).toContain("max_age=31557601");
    expect(finding.detail).toContain("31557600");
  });

  it("reports none mode as an intentional no-protection transition", async () => {
    const resolver = mappedResolver({
      "_mta-sts.example.invalid|TXT": message([answer(16, "v=STSv1; id=removalstep;")]),
      "example.invalid|MX": message([answer(15, "10 mx.example.invalid.")]),
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        policyResponse(["version: STSv1", "mode: none", "max_age: 86400"].join("\r\n")),
      ),
    );

    const finding = await mtasts.check.run({
      domain: "example.invalid",
      resolver,
      fetcher,
    });

    expect(finding.status).toBe("warn");
    expect(finding.observed).toContain("mode=none");
    expect(finding.detail).toContain("removal transition");
  });

  it("does not score absent MTA-STS higher than testing mode", async () => {
    const absent = await mtasts.check.run({
      domain: "example.invalid",
      resolver: mappedResolver({}),
      fetcher: vi.fn<typeof fetch>(),
    });

    expect(absent.status).toBe("warn");
    expect(absent.detail).toContain("No MTA-STS discovery record");
  });

  it.each([
    ["loopback IPv4", { "mta-sts.example.invalid|A": message([answer(1, "127.0.0.1")]) }],
    ["private RFC 1918 IPv4", { "mta-sts.example.invalid|A": message([answer(1, "172.16.0.1")]) }],
    ["link-local IPv4", { "mta-sts.example.invalid|A": message([answer(1, "169.254.169.254")]) }],
    [
      "loopback IPv6",
      {
        "mta-sts.example.invalid|A": message([]),
        "mta-sts.example.invalid|AAAA": message([answer(28, "::1")]),
      },
    ],
    [
      "mixed public and private IPv4",
      {
        "mta-sts.example.invalid|A": message([answer(1, "8.8.8.8"), answer(1, "192.168.1.10")]),
      },
    ],
    ["no resolved public addresses", { "mta-sts.example.invalid|A": message([]) }],
  ] as const)(
    "refuses to fetch an MTA-STS policy when the policy host resolves to %s",
    async (_label, overrides) => {
      const resolver = mappedResolver({
        "_mta-sts.example.invalid|TXT": message([answer(16, "v=STSv1; id=privatehost;")]),
        ...overrides,
      });
      const fetcher = vi.fn<typeof fetch>(() =>
        Promise.resolve(
          policyResponse(
            ["version: STSv1", "mode: enforce", "mx: mx.example.invalid", "max_age: 604800"].join(
              "\r\n",
            ),
          ),
        ),
      );

      const finding = await mtasts.check.run({
        domain: "example.invalid",
        resolver,
        fetcher,
      });

      expect(finding.status).toBe("fail");
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it.each(["example.local", "service.internal", "localhost"])(
    "refuses to fetch an MTA-STS policy for non-public domain %s",
    async (targetDomain) => {
      const resolver = mappedResolver({
        [`_mta-sts.${targetDomain}|TXT`]: message([answer(16, "v=STSv1; id=localdomain;")]),
        [`mta-sts.${targetDomain}|A`]: message([answer(1, "8.8.8.8")]),
      });
      const fetcher = vi.fn<typeof fetch>(() =>
        Promise.resolve(
          policyResponse(
            ["version: STSv1", "mode: enforce", "mx: mx.example.invalid", "max_age: 604800"].join(
              "\r\n",
            ),
          ),
        ),
      );

      const finding = await mtasts.check.run({
        domain: targetDomain,
        resolver,
        fetcher,
      });

      expect(finding.status).toBe("fail");
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
});

function mappedResolver(responses: Readonly<Record<string, DohJsonMessage>>): Resolver {
  const defaults: Readonly<Record<string, DohJsonMessage>> = {
    "mta-sts.example.invalid|A": message([answer(1, "8.8.8.8")]),
  };
  return {
    query(name, type) {
      const key = `${name}|${type}`;
      return Promise.resolve({
        transport: "json",
        resolver: "primary",
        message: responses[key] ?? defaults[key] ?? message([]),
      });
    },
  };
}

function message(Answer: readonly { type: number; data: string }[]): DohJsonMessage {
  return {
    Status: 0,
    Answer: Answer.map((record) => ({
      name: "example.invalid.",
      TTL: 300,
      ...record,
    })),
  };
}

function answer(type: number, data: string) {
  return { type, data };
}

function policyResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
