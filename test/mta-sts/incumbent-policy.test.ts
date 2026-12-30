import { describe, expect, it, vi } from "vitest";

import {
  fetchMtaStsPolicy,
  MAX_MTA_STS_POLICY_BODY_BYTES,
  parseMtaStsPolicy,
  readBoundedUtf8,
  sameNormalizedMxSet,
} from "../../src/mta-sts/incumbent-policy";

const domain = "example.invalid";
const enforce = "version: STSv1\r\nmode: enforce\r\nmx: mx.example.invalid\r\nmax_age: 1209600\r\n";

// RFC 8461 section 3.2, RFC 5321 section 4.1.2 and RFC 5234 Appendix B.1.
// Each production is exercised in a complete policy, including imported terminals.
const withField = (field: string) => `version: STSv1\nmode: enforce\nmax_age: 1209600\n${field}`;
const withMx = (value: string) => withField(`mx: ${value}`);
const withExtension = (value: string) => `${enforce}x: ${value}`;
const conformance = [
  ["sts-policy-record / sts-policy-field", enforce, ""],
  ["sts-policy-record trailing WSP", `${enforce.slice(0, -2)} \t`, `${enforce}\n`],
  [
    "sts-policy-field-delim / SP / HTAB / WSP",
    withField("mx:\t mx.example.invalid \t"),
    withField("mx : mx.example.invalid"),
  ],
  [
    "WSP excludes Unicode whitespace",
    withMx("mx.example.invalid"),
    withMx("\u00a0mx.example.invalid"),
  ],
  ["sts-policy-version / version-field", enforce, enforce.replace("version:", "Version:")],
  ["sts-policy-version-value", enforce, enforce.replace("STSv1", "stsv1")],
  ["sts-policy-mode / mode-field", enforce, enforce.replace("mode:", "Mode:")],
  [
    "sts-policy-mode-value testing",
    enforce.replace("enforce", "testing"),
    enforce.replace("enforce", "ENFORCE"),
  ],
  [
    "sts-policy-mode-value none",
    "version: STSv1\nmode: none\nmax_age: 0",
    enforce.replace("enforce", "invalid"),
  ],
  ["sts-policy-mx / mx-field", enforce, enforce.replace("mx:", "MX:")],
  ["sts-policy-mx-value wildcard", withMx("*.example.invalid"), withMx("example.*.invalid")],
  ["sts-policy-mx-value wildcard Domain required", withMx("*.a"), withMx("*.")],
  ["Domain terminal label", withMx("mx.example.invalid"), withMx("mx.example.invalid.")],
  ["Domain nonempty labels", withMx("a.b"), withMx("a..b")],
  ["sub-domain / Let-dig / ALPHA / DIGIT", withMx("A.0.z"), withMx("-a.example.invalid")],
  ["Ldh-str final Let-dig", withMx("a-b.example.invalid"), withMx("a-.example.invalid")],
  [
    "sub-domain 63-octet limit",
    withMx(`${"a".repeat(63)}.invalid`),
    withMx(`${"a".repeat(64)}.invalid`),
  ],
  ["ALPHA excludes Unicode folding", withMx("K.example.invalid"), withMx("\u212a.example.invalid")],
  ["sts-policy-max-age / max-age-field", enforce, enforce.replace("max_age:", "Max_age:")],
  [
    "sts-policy-max-age-value / DIGIT",
    enforce.replace("1209600", "0000000000"),
    enforce.replace("1209600", "00000000000"),
  ],
  ["DIGIT excludes signs", enforce.replace("1209600", "0"), enforce.replace("1209600", "+1")],
  ["sts-policy-extension / ext-name / alphanum", `${enforce}A0_.-: value`, `${enforce}_x: value`],
  [
    "sts-policy-ext-name 32-character limit",
    `${enforce}${"x".repeat(32)}: value`,
    `${enforce}${"x".repeat(33)}: value`,
  ],
  ["sts-policy-ext-value", withExtension("a b"), withExtension("")],
  ["sts-policy-vchar ASCII excludes CTLs", withExtension("!~"), withExtension("a\tb")],
  ["sts-policy-vchar UTF8-2", withExtension("\u0080\u07ff"), withExtension("\u007f")],
  [
    "sts-policy-vchar UTF8-3 excludes surrogates",
    withExtension("\u0800\ud7ff\ue000\uffff"),
    withExtension("\ud800"),
  ],
  ["sts-policy-vchar UTF8-4", withExtension("\u{10000}\u{10ffff}"), withExtension("\udfff")],
  ["sts-policy-term LF", enforce.replaceAll("\r\n", "\n"), enforce.replaceAll("\r\n", "\r")],
  ["sts-policy-term CRLF / CR", enforce, enforce.replace("\r\n", "\r\r\n")],
  [
    "sts-policy-record consumes final line separator",
    withMx("mx.example.invalid"),
    withMx("mx.example.invalid\u2028"),
  ],
  [
    "sts-policy-record consumes final paragraph separator",
    withMx("mx.example.invalid"),
    withMx("mx.example.invalid\u2029"),
  ],
] as const;

describe("RFC policy grammar conformance", () => {
  it.each(conformance)(
    "%s accepts and rejects its grammar boundaries",
    (_production, valid, invalid) => {
      expect(parseMtaStsPolicy(valid)).not.toBeNull();
      expect(parseMtaStsPolicy(invalid)).toBeNull();
    },
  );
});

describe("incumbent MTA-STS policy reader", () => {
  it("uses a manual redirect policy and a timeout signal for the exact policy URL", async () => {
    const fetcher = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(enforce, { headers: { "content-type": "text/plain; charset=utf-8" } }),
      );

    await expect(fetchMtaStsPolicy(domain, fetcher)).resolves.toMatchObject({
      mode: "enforce",
      mxPatterns: ["mx.example.invalid"],
    });
    const [url, request] = fetcher.mock.calls[0] ?? [];
    expect(String(url)).toBe(`https://mta-sts.${domain}/.well-known/mta-sts.txt`);
    expect(request).toMatchObject({ redirect: "manual", signal: expect.any(AbortSignal) });
  });

  it.each([
    ["redirect", new Response(null, { status: 301 })],
    ["non-success status", new Response(null, { status: 404 })],
    ["invalid media type", new Response(enforce, { headers: { "content-type": "text/html" } })],
    [
      "invalid grammar",
      new Response("version: STSv1\r\nmode: enforce\r\nmax_age: 1209600\r\n", {
        headers: { "content-type": "text/plain" },
      }),
    ],
  ])("fails closed on an incumbent with %s", async (_name, response) => {
    await expect(
      fetchMtaStsPolicy(domain, vi.fn<typeof globalThis.fetch>().mockResolvedValue(response)),
    ).resolves.toBeNull();
  });

  it("rejects a policy value with a control character before whitespace normalization", async () => {
    await expect(
      fetchMtaStsPolicy(
        domain,
        vi
          .fn<typeof globalThis.fetch>()
          .mockResolvedValue(
            new Response(
              "version: STSv1\r\nmode: \venforce\r\nmx: mx.example.invalid\r\nmax_age: 1209600\r\n",
              { headers: { "content-type": "text/plain" } },
            ),
          ),
      ),
    ).resolves.toBeNull();
  });

  it("accepts RFC WSP after delimiters and at field ends", () => {
    expect(
      parseMtaStsPolicy(
        "version:\tSTSv1\t \r\nmode:\tenforce \t\r\nmx:\tmx.example.invalid\t\r\nmax_age:\t1209600 \t\r\n",
      ),
    ).toMatchObject({
      mode: "enforce",
      mxPatterns: ["mx.example.invalid"],
      maxAge: 1_209_600,
    });
  });

  it.each([31557600, 31557601, 9999999999])(
    "checks max_age %i in both strict readers",
    async (age) => {
      const body = enforce.replace("1209600", String(age));
      const expected = age === 31557600 ? expect.objectContaining({ maxAge: age }) : null;
      expect(parseMtaStsPolicy(body)).toEqual(expected);
      await expect(fetchMtaStsPolicy(domain, async () => new Response(body))).resolves.toEqual(
        expected,
      );
    },
  );

  it("rejects malformed and unsupported incumbent charset parameters", async () => {
    for (const contentType of [
      'text/plain; charset="utf-16 broken"',
      "text/plain; charset=utf-16",
      "text/plain; charset=utf-8; charset=iso-8859-1",
      'text/plain; charset="utf-8',
      "text/plain; charset=; charset=utf-8",
    ]) {
      await expect(
        fetchMtaStsPolicy(
          domain,
          vi
            .fn<typeof globalThis.fetch>()
            .mockResolvedValue(new Response(enforce, { headers: { "content-type": contentType } })),
        ),
      ).resolves.toBeNull();
    }
  });

  it("cancels a streamed body that crosses the byte ceiling", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_MTA_STS_POLICY_BODY_BYTES + 1));
        controller.close();
      },
    });
    await expect(
      fetchMtaStsPolicy(
        domain,
        vi
          .fn<typeof globalThis.fetch>()
          .mockResolvedValue(new Response(body, { headers: { "content-type": "text/plain" } })),
      ),
    ).resolves.toBeNull();
  });

  it("refuses valid enforce bytes followed by an oversize chunk without awaiting cancellation", async () => {
    const { body, cancellationRequested } = validPrefixThenOversizeBody();

    await expect(
      settlesWithoutHarnessTimeout(
        readBoundedUtf8(
          new Response(body, { headers: { "content-type": "text/plain" } }),
          MAX_MTA_STS_POLICY_BODY_BYTES,
        ),
      ),
    ).resolves.toBeNull();
    expect(cancellationRequested()).toBe(true);
  });

  it("fails closed when the timeout signal aborts the request", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    const fetcher = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      if (init?.signal?.aborted) throw new DOMException("timed out", "AbortError");
      return new Response(enforce, { headers: { "content-type": "text/plain" } });
    });
    try {
      await expect(fetchMtaStsPolicy(domain, fetcher)).resolves.toBeNull();
    } finally {
      timeout.mockRestore();
    }
  });

  it("fails closed when the response body stalls after a successful fetch", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const stalledBody = new ReadableStream<Uint8Array>({
      pull: () => new Promise<void>(() => {}),
    });
    const fetcher = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      setTimeout(() => controller.abort(), 0);
      return new Response(stalledBody, { headers: { "content-type": "text/plain" } });
    });
    try {
      await expect(fetchMtaStsPolicy(domain, fetcher)).resolves.toBeNull();
    } finally {
      timeout.mockRestore();
    }
  });

  it("rejects a stalled body after a complete valid enforce prefix when its signal aborts", async () => {
    const controller = new AbortController();
    let emittedPrefix = false;
    const stalledBody = new ReadableStream<Uint8Array>({
      pull(streamController) {
        if (!emittedPrefix) {
          emittedPrefix = true;
          streamController.enqueue(new TextEncoder().encode(enforce));
          return;
        }
        setTimeout(() => controller.abort(), 0);
        return new Promise<void>(() => {});
      },
    });

    await expect(
      readBoundedUtf8(
        new Response(stalledBody, { headers: { "content-type": "text/plain" } }),
        MAX_MTA_STS_POLICY_BODY_BYTES,
        controller.signal,
      ),
    ).rejects.toThrow("MTA-STS policy read timed out");
  });

  it("compares normalized MX values as exact sets and keeps wildcard values literal", () => {
    expect(sameNormalizedMxSet(["MX.EXAMPLE.INVALID."], ["mx.example.invalid"])).toBe(true);
    expect(sameNormalizedMxSet(["*.example.invalid"], ["mx.example.invalid"])).toBe(false);
  });

  it.each(["localhost", "127.0.0.1", "service.local", "service.internal", "example.invalid:8443"])(
    "refuses disallowed domain %s without issuing a fetch",
    async (targetDomain) => {
      const fetcher = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response(enforce, { headers: { "content-type": "text/plain" } }));
      await expect(fetchMtaStsPolicy(targetDomain, fetcher)).resolves.toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("refuses incumbent policy fetch when a supplied resolver returns non-public or empty addresses", async () => {
    for (const answerData of [["127.0.0.1"], ["172.16.0.1"], ["169.254.169.254"], []]) {
      const fetcher = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response(enforce, { headers: { "content-type": "text/plain" } }));
      const resolver = {
        query: (_name: string, type: string) =>
          Promise.resolve({
            transport: "json" as const,
            resolver: "primary" as const,
            message: {
              Status: 0,
              Answer:
                type === "A"
                  ? answerData.map((data) => ({
                      name: `mta-sts.${domain}.`,
                      type: 1,
                      TTL: 300,
                      data,
                    }))
                  : [],
            },
          }),
      };

      await expect(fetchMtaStsPolicy(domain, fetcher, resolver)).resolves.toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
    }
  });

  it("fetches incumbent policy when a supplied resolver returns only public addresses", async () => {
    const fetcher = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(enforce, { headers: { "content-type": "text/plain; charset=utf-8" } }),
      );
    const resolver = {
      query: (_name: string, type: string) =>
        Promise.resolve({
          transport: "json" as const,
          resolver: "primary" as const,
          message: {
            Status: 0,
            Answer:
              type === "A"
                ? [{ name: `mta-sts.${domain}.`, type: 1, TTL: 300, data: "8.8.8.8" }]
                : [],
          },
        }),
    };

    await expect(fetchMtaStsPolicy(domain, fetcher, resolver)).resolves.toMatchObject({
      mode: "enforce",
      mxPatterns: ["mx.example.invalid"],
    });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("trims extension values with long interior horizontal-whitespace runs in linear time", () => {
    const policy = `${enforce}x: a${" ".repeat(25_000)}b\r\n`;
    const started = performance.now();
    const parsed = parseMtaStsPolicy(policy);
    const elapsedMs = performance.now() - started;

    expect(parsed).toEqual({
      mode: "enforce",
      mxPatterns: ["mx.example.invalid"],
      maxAge: 1_209_600,
    });
    expect(elapsedMs).toBeLessThan(250);
  });
});

function validPrefixThenOversizeBody(): {
  readonly body: ReadableStream<Uint8Array>;
  readonly cancellationRequested: () => boolean;
} {
  const prefix = new TextEncoder().encode(enforce);
  let cancelled = false;
  return {
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(prefix);
        controller.enqueue(new Uint8Array(MAX_MTA_STS_POLICY_BODY_BYTES - prefix.byteLength + 1));
      },
      cancel() {
        cancelled = true;
        return new Promise<void>(() => {});
      },
    }),
    cancellationRequested: () => cancelled,
  };
}

async function settlesWithoutHarnessTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("MTA-STS reader did not settle")), 100);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
