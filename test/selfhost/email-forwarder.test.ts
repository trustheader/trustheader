import { afterEach, describe, expect, it } from "vitest";
import {
  createEmailForwarder,
  type ForwardableIntakeEmail,
} from "../../src/selfhost/email-forwarder";
import { MAX_INTAKE_BYTES } from "../../src/selfhost/intake";
import {
  buildAdversarialEmail,
  buildDmarcAggregateEmail,
  startLocalIntakeServer,
  TEST_INTAKE_TOKEN,
  TEST_REPORT_ADDRESS,
  TEST_REPORTING_DOMAIN,
} from "./intake-pipeline-fixture.mjs";

function makeMessage(
  raw: Uint8Array,
  {
    from = "dmarc@reporter.example.org",
    to = TEST_REPORT_ADDRESS,
    rawSize = raw.byteLength,
  }: { from?: string; to?: string; rawSize?: number } = {},
) {
  let rejectedReason: string | undefined;
  const message: ForwardableIntakeEmail = {
    from,
    to,
    headers: new Headers(),
    raw: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(raw));
        controller.close();
      },
    }),
    rawSize,
    setReject(reason) {
      rejectedReason = reason;
    },
  };
  return {
    message,
    get rejectedReason() {
      return rejectedReason;
    },
  };
}

describe("self-hosted Cloudflare Email Forwarding Worker", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it("refuses insecure HTTP URLs, embedded credentials, or missing token by default", async () => {
    const forwarder = createEmailForwarder({
      fetch: () => Promise.resolve(new Response(null, { status: 202 })),
    });
    const raw = buildDmarcAggregateEmail({ reportId: "cf-config" });

    await expect(
      forwarder.email(makeMessage(raw).message, {
        INTAKE_URL: "http://intake.example.com",
        INTAKE_TOKEN: TEST_INTAKE_TOKEN,
      }),
    ).rejects.toThrow("INTAKE_URL");

    await expect(
      forwarder.email(makeMessage(raw).message, {
        INTAKE_URL: "https://user:pass@intake.example.com",
        INTAKE_TOKEN: TEST_INTAKE_TOKEN,
      }),
    ).rejects.toThrow("INTAKE_URL");

    await expect(
      forwarder.email(makeMessage(raw).message, {
        INTAKE_URL: "https://intake.example.com",
        INTAKE_TOKEN: "",
      }),
    ).rejects.toThrow("INTAKE_URL");
  });

  it("forwards over HTTPS with redirect: error and maps 4xx vs 5xx responses safely", async () => {
    const seenInits: RequestInit[] = [];
    const seenUrls: string[] = [];
    let nextResponse = () => new Response(JSON.stringify({ status: "accepted" }), { status: 202 });

    const forwarder = createEmailForwarder({
      fetch: (input, init) => {
        seenUrls.push(String(input));
        seenInits.push(init ?? {});
        return Promise.resolve(nextResponse());
      },
    });
    const env = {
      INTAKE_URL: "https://intake.example.com",
      INTAKE_TOKEN: TEST_INTAKE_TOKEN,
      REPORTING_DOMAIN: TEST_REPORTING_DOMAIN,
    };

    const accepted = makeMessage(buildDmarcAggregateEmail({ reportId: "cf-ok" }));
    await forwarder.email(accepted.message, env);
    expect(accepted.rejectedReason).toBeUndefined();
    expect(seenUrls[0]).toContain("https://intake.example.com/intake?");
    expect(seenInits[0]?.redirect).toBe("error");

    nextResponse = () =>
      new Response(JSON.stringify({ status: "rejected", reason: "recipient is not active\r\n" }), {
        status: 422,
      });
    const rejected = makeMessage(buildDmarcAggregateEmail({ reportId: "cf-422" }));
    await forwarder.email(rejected.message, env);
    expect(rejected.rejectedReason).toBe("recipient is not active");

    nextResponse = () => new Response(JSON.stringify({ status: "unavailable" }), { status: 503 });
    const transient = makeMessage(buildDmarcAggregateEmail({ reportId: "cf-503" }));
    await expect(forwarder.email(transient.message, env)).rejects.toThrow("503");
    expect(transient.rejectedReason).toBeUndefined();
  });

  it("AC2: enforces size and scope ceilings before forwarding and routes through existing hostile-input limits", async () => {
    const maxBytes = 8 * 1024;
    const intake = await startLocalIntakeServer({
      maxRawReportBytes: maxBytes,
      maxDecompressedBytes: 64 * 1024,
    });
    cleanups.push(() => intake.close());

    const forwarder = createEmailForwarder({ allowInsecureHttp: true });
    const env = {
      INTAKE_URL: intake.url,
      INTAKE_TOKEN: TEST_INTAKE_TOKEN,
      REPORTING_DOMAIN: TEST_REPORTING_DOMAIN,
      MAX_RAW_REPORT_BYTES: String(maxBytes),
    };

    // 1. Out-of-scope recipient rejected before hitting /intake.
    const outOfScope = makeMessage(
      buildDmarcAggregateEmail({ reportId: "cf-oob", to: "nobody@unrelated.example.org" }),
      { to: "nobody@unrelated.example.org" },
    );
    await forwarder.email(outOfScope.message, env);
    expect(outOfScope.rejectedReason).toBe("recipient is outside the reporting domain");

    // 2. Oversized declared rawSize rejected before buffering or forwarding.
    const oversizedDeclared = makeMessage(new Uint8Array(16), { rawSize: MAX_INTAKE_BYTES + 1 });
    await forwarder.email(oversizedDeclared.message, env);
    expect(oversizedDeclared.rejectedReason).toBe("message exceeds maximum intake size");

    // 3. Lying rawSize with oversized stream rejected by readBoundedBytes.
    const oversizedStream = makeMessage(new Uint8Array(maxBytes + 64), { rawSize: 64 });
    await forwarder.email(oversizedStream.message, env);
    expect(oversizedStream.rejectedReason).toBe("message exceeds maximum intake size");

    expect(intake.queued).toHaveLength(0);

    // 4. Valid report + adversarial payloads flow through handleIntake -> createIngestHandler -> decodeMessage.
    const valid = makeMessage(buildDmarcAggregateEmail({ reportId: "cf-e2e-ok" }));
    await forwarder.email(valid.message, env);
    expect(valid.rejectedReason).toBeUndefined();

    for (const fixtureId of [
      "zip-bomb",
      "oversized-decompressed-payload",
      "deeply-nested-containers",
      "billion-laughs",
    ]) {
      const hostile = makeMessage(buildAdversarialEmail(fixtureId));
      await forwarder.email(hostile.message, env);
      expect(hostile.rejectedReason).toBeUndefined();
    }

    const errorCodes = intake.decoded.map((entry) => entry.result.reports[0]?.error?.code ?? null);
    expect(errorCodes).toEqual([
      null,
      "zip-entry-size-exceeded",
      "decompressed-size-exceeded",
      "container-depth-exceeded",
      "doctype-or-entity",
    ]);

    // 5. Rate limiter exhaustion propagates back to setReject via 422.
    intake.setRateLimitAllow(() => false);
    const rateLimited = makeMessage(buildDmarcAggregateEmail({ reportId: "cf-rate-limited" }));
    await forwarder.email(rateLimited.message, env);
    expect(rateLimited.rejectedReason).toBe("recipient admission budget exceeded");
  });
});
