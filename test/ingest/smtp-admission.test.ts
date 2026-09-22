import { describe, expect, it, vi } from "vitest";

import { decideSmtpAdmission, smtpRecipientBudgetKey } from "../../src/ingest/smtp-admission";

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

  it.each([
    [true, "admit", "recipient-window-within-budget"],
    [false, "reject", "recipient-window-budget-exceeded"],
  ] as const)(
    "maps a limiter outcome into the frozen budget decision (%s)",
    async (success, disposition, reason) => {
      const keys: string[] = [];
      const limit = vi.fn((input: { readonly key: string }) => {
        keys.push(input.key);
        return Promise.resolve({ success });
      });

      await expect(
        decideSmtpAdmission({
          recipient: "token@reports.example.invalid",
          maximum: 120,
          limiter: { limit },
        }),
      ).resolves.toEqual({
        dimension: "smtp-message-count",
        scope: "recipient-window",
        maximum: 120,
        attempted: 1,
        disposition,
        reason,
      });

      expect(limit).toHaveBeenCalledOnce();
      expect(limit).toHaveBeenCalledWith({
        key: expect.stringMatching(/^smtp-recipient-v1:[0-9a-f]{64}$/u),
      });
      expect(keys).toHaveLength(1);
      expect(keys[0] ?? "").not.toContain("token@reports.example.invalid");
    },
  );

  it.each([0, -1, 1.5, Number.NaN])("rejects an invalid configured maximum %s", async (maximum) => {
    await expect(
      decideSmtpAdmission({
        recipient: "token@reports.example.invalid",
        maximum,
        limiter: { limit: () => Promise.resolve({ success: true }) },
      }),
    ).rejects.toThrow("SMTP recipient-window limit must be a positive integer");
  });
});
