import { describe, expect, it, vi } from "vitest";

import {
  decideSmtpAdmission,
  smtpRecipientBudgetKey,
  smtpRecipientSenderBudgetKey,
  smtpSenderSubBudget,
} from "../../src/ingest/smtp-admission";

describe("SMTP recipient-window admission", () => {
  it("uses a stable pseudonymous key instead of storing the envelope recipient", async () => {
    const recipient = "same-token@reports.example.invalid";

    const first = await smtpRecipientBudgetKey(recipient);
    const second = await smtpRecipientBudgetKey(recipient.toUpperCase());

    expect(first).toBe(second);
    expect(first).toMatch(/^smtp-recipient-v1:[0-9a-f]{64}$/u);
    expect(first).not.toContain("same-token");
    expect(first).not.toContain("reports.example.invalid");
  });

  it("keys the sender sub-budget by pseudonymous recipient and normalised sender domain", async () => {
    const recipient = "same-token@reports.example.invalid";

    const first = await smtpRecipientSenderBudgetKey(recipient, "dmarc@reporter.example.invalid");
    const second = await smtpRecipientSenderBudgetKey(
      recipient.toUpperCase(),
      "<other-local@REPORTER.EXAMPLE.INVALID.>",
    );
    const differentSender = await smtpRecipientSenderBudgetKey(
      recipient,
      "dmarc@other-reporter.example.invalid",
    );
    const differentRecipient = await smtpRecipientSenderBudgetKey(
      "other-token@reports.example.invalid",
      "dmarc@reporter.example.invalid",
    );

    expect(first).toBe(second);
    expect(first).not.toBe(differentSender);
    expect(first).not.toBe(differentRecipient);
    expect(first).toMatch(/^smtp-recipient-sender-v1:[0-9a-f]{64}$/u);
    expect(first).not.toContain("same-token");
    expect(first).not.toContain("reporter.example.invalid");

    const emptyA = await smtpRecipientSenderBudgetKey(recipient, "");
    const emptyB = await smtpRecipientSenderBudgetKey(recipient, "<>");
    expect(emptyA).toBe(emptyB);

    const malformedA = await smtpRecipientSenderBudgetKey(recipient, "no-domain");
    const malformedB = await smtpRecipientSenderBudgetKey(recipient, "user@bad..domain");
    expect(malformedA).toBe(malformedB);
    expect(malformedA).not.toBe(emptyA);
  });

  it.each([
    [1, 1, 1],
    [2, 1, 2],
    [3, 1, 3],
    [4, 1, 4],
    [10, 2, 5],
    [120, 30, 4],
  ] as const)(
    "derives bounded per-sender sub-budget for recipient limit %s",
    (recipientLimit, expectedMaximum, expectedDelta) => {
      expect(smtpSenderSubBudget(recipientLimit)).toEqual({
        maximum: expectedMaximum,
        delta: expectedDelta,
      });
    },
  );

  it("maps an admitted limiter outcome into the frozen budget decision", async () => {
    const calls: { readonly key: string; readonly delta?: number }[] = [];
    const limit = vi.fn((input: { readonly key: string; readonly delta?: number }) => {
      calls.push(input);
      return Promise.resolve({ success: true });
    });

    await expect(
      decideSmtpAdmission({
        recipient: "token@reports.example.invalid",
        sender: "dmarc@reporter.example.invalid",
        maximum: 120,
        limiter: { limit },
      }),
    ).resolves.toEqual({
      dimension: "smtp-message-count",
      scope: "recipient-window",
      maximum: 120,
      attempted: 1,
      disposition: "admit",
      reason: "recipient-window-within-budget",
    });

    expect(calls).toEqual([
      {
        key: expect.stringMatching(/^smtp-recipient-sender-v1:[0-9a-f]{64}$/u),
        delta: 4,
      },
      {
        key: expect.stringMatching(/^smtp-recipient-v1:[0-9a-f]{64}$/u),
      },
    ]);
    for (const call of calls) {
      expect(call.key).not.toContain("token@reports.example.invalid");
      expect(call.key).not.toContain("reporter.example.invalid");
    }
  });

  it("rejects at the sender sub-budget without charging the recipient counter", async () => {
    const keys: string[] = [];
    const limit = vi.fn((input: { readonly key: string; readonly delta?: number }) => {
      keys.push(input.key);
      return Promise.resolve({ success: false });
    });

    await expect(
      decideSmtpAdmission({
        recipient: "token@reports.example.invalid",
        sender: "dmarc@reporter.example.invalid",
        maximum: 120,
        limiter: { limit },
      }),
    ).resolves.toEqual({
      dimension: "smtp-message-count",
      scope: "recipient-window",
      maximum: 30,
      attempted: 1,
      disposition: "reject",
      reason: "sender-domain-window-budget-exceeded",
    });

    expect(keys).toEqual([expect.stringMatching(/^smtp-recipient-sender-v1:[0-9a-f]{64}$/u)]);
  });

  it("keeps capacity for another sender domain when one sender exhausts its sub-budget", async () => {
    const counts = new Map<string, number>();
    const maximum = 12;
    const limiter = {
      limit(input: { readonly key: string; readonly delta?: number }) {
        const current = counts.get(input.key) ?? 0;
        if (current >= maximum) {
          return Promise.resolve({ success: false });
        }
        counts.set(input.key, current + (input.delta ?? 1));
        return Promise.resolve({ success: true });
      },
    };

    const recipient = "token@reports.example.invalid";
    for (let index = 0; index < 3; index += 1) {
      const decision = await decideSmtpAdmission({
        recipient,
        sender: `user-${String(index)}@sender-a.example.invalid`,
        maximum,
        limiter,
      });
      expect(decision.disposition).toBe("admit");
    }

    const rejected = await decideSmtpAdmission({
      recipient,
      sender: "user-4@sender-a.example.invalid",
      maximum,
      limiter,
    });
    expect(rejected).toMatchObject({
      disposition: "reject",
      maximum: 3,
      reason: "sender-domain-window-budget-exceeded",
    });

    const otherSender = await decideSmtpAdmission({
      recipient,
      sender: "dmarc@sender-b.example.invalid",
      maximum,
      limiter,
    });
    expect(otherSender).toMatchObject({
      disposition: "admit",
      maximum,
      reason: "recipient-window-within-budget",
    });

    // Three additional sender domains filling the remaining recipient capacity still hit the recipient cap.
    for (const domain of [
      "sender-b.example.invalid",
      "sender-b.example.invalid",
      "sender-c.example.invalid",
      "sender-c.example.invalid",
      "sender-c.example.invalid",
      "sender-d.example.invalid",
      "sender-d.example.invalid",
      "sender-d.example.invalid",
    ]) {
      const decision = await decideSmtpAdmission({
        recipient,
        sender: `dmarc@${domain}`,
        maximum,
        limiter,
      });
      expect(decision.disposition).toBe("admit");
    }

    const recipientExceeded = await decideSmtpAdmission({
      recipient,
      sender: "dmarc@sender-e.example.invalid",
      maximum,
      limiter,
    });
    expect(recipientExceeded).toMatchObject({
      disposition: "reject",
      maximum,
      reason: "recipient-window-budget-exceeded",
    });
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects an invalid configured maximum %s", async (maximum) => {
    await expect(
      decideSmtpAdmission({
        recipient: "token@reports.example.invalid",
        sender: "dmarc@reporter.example.invalid",
        maximum,
        limiter: { limit: () => Promise.resolve({ success: true }) },
      }),
    ).rejects.toThrow("SMTP recipient-window limit must be a positive integer");
  });
});
