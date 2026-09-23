import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import SpamCheckPage, {
  isSpamCheckResult,
  SpamCheckResult,
  submitSpamCheck,
} from "../../src/client/spam-check.jsx";

const result = {
  score: -0.1,
  rules: [
    {
      name: "DKIM_SIGNED",
      score: 0,
      description: "Message has a DKIM signature",
    },
  ],
  report: "No significant spam signals were found.\n",
};

describe("spam-check client", () => {
  it("renders the v2 Findings structure without changing the upload boundary", () => {
    const page = renderToStaticMarkup(createElement(SpamCheckPage));
    const findings = renderToStaticMarkup(createElement(SpamCheckResult, { result }));

    expect(page).toContain('data-v2-findings="spam-check"');
    expect(page).toContain("sent to Postmark&#x27;s SpamCheck API for this request");
    expect(page).toContain("Nothing is sent when you choose a file.");
    expect(page).toContain('aria-label="Upload a raw message"');
    expect(page).toContain('aria-label="Spam check privacy disclosure"');
    expect(findings).toContain('data-screen="spam-check-result"');
    expect(findings).toContain('data-v2-finding="spam-check-score"');
    expect(findings).toContain('data-v2-evidence="spam-check-rules"');
    expect(findings).toContain('data-v2-evidence="spam-check-report"');
    expect(findings).toContain('data-v2-remediation="spam-check"');
    expect(findings).toContain('data-testid="spam-check-score"');
  });

  it("sends the selected file only when the submit action calls the request helper", async () => {
    const file = new File(["From: sender@example.invalid\r\n\r\nHello"], "message.eml", {
      type: "message/rfc822",
    });
    const request = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ apiVersion: "v1", status: "ok", data: result }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(submitSpamCheck(file, request)).resolves.toEqual(result);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "/api/v1/spam-check",
      expect.objectContaining({
        method: "POST",
        body: file,
        headers: expect.objectContaining({ "content-type": "message/rfc822" }),
      }),
    );
  });

  it("preserves honest rate-limit and upstream failure messages", async () => {
    const file = new File(["message"], "message.eml", { type: "message/rfc822" });
    const rateLimited = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            status: "error",
            error: {
              code: "rate-limit-exceeded",
              message: "The SpamCheck service is rate limited right now.",
            },
          }),
          { status: 429 },
        ),
      ),
    );
    const unavailable = vi.fn(() => Promise.resolve(new Response("bad gateway", { status: 502 })));

    await expect(submitSpamCheck(file, rateLimited)).rejects.toMatchObject({
      code: "rate-limit-exceeded",
      status: 429,
      message: "The SpamCheck service is rate limited right now.",
    });
    await expect(submitSpamCheck(file, unavailable)).rejects.toMatchObject({ status: 502 });
  });

  it("rejects a result that cannot support the score, rules, and report surface", async () => {
    const file = new File(["message"], "message.eml", { type: "message/rfc822" });
    const request = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ status: "ok", data: { score: 1 } }), { status: 200 }),
      ),
    );

    await expect(submitSpamCheck(file, request)).rejects.toMatchObject({ status: 502 });
    expect(isSpamCheckResult(result)).toBe(true);
    expect(isSpamCheckResult({ ...result, rules: [{ ...result.rules[0], name: null }] })).toBe(
      true,
    );
    expect(isSpamCheckResult({ score: 1, rules: [], report: 4 })).toBe(false);
  });

  it("renders a rule whose name could not be derived without inventing one", () => {
    const unnamedResult = {
      ...result,
      rules: [{ name: null, score: 0.8, description: "Unmatched recorded description" }],
    };
    const findings = renderToStaticMarkup(
      createElement(SpamCheckResult, { result: unnamedResult }),
    );

    expect(findings).toContain("score 0.8");
    expect(findings).toContain("Unmatched recorded description");
    expect(findings).not.toContain(">null<");
  });
});
