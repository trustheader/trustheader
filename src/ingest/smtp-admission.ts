import { budgetDecision, type IngestBudgetDecision } from "./budget";

export interface SmtpAdmissionLimiter {
  limit(input: { readonly key: string }): Promise<{ readonly success: boolean }>;
}

export interface SmtpAdmissionInput {
  readonly recipient: string;
  readonly maximum: number;
  readonly limiter: SmtpAdmissionLimiter;
}

const textEncoder = new TextEncoder();

export async function smtpRecipientBudgetKey(recipient: string): Promise<string> {
  const normalized = recipient.trim().toLowerCase();
  const digest = await crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(`dmarc-reporties:smtp-recipient:v1:${normalized}`),
  );
  const hexadecimal = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `smtp-recipient-v1:${hexadecimal}`;
}

export async function decideSmtpAdmission({
  recipient,
  maximum,
  limiter,
}: SmtpAdmissionInput): Promise<IngestBudgetDecision> {
  if (!Number.isSafeInteger(maximum) || maximum < 1) {
    throw new Error("SMTP recipient-window limit must be a positive integer");
  }

  const outcome = await limiter.limit({
    key: await smtpRecipientBudgetKey(recipient),
  });
  return budgetDecision({
    dimension: "smtp-message-count",
    scope: "recipient-window",
    maximum,
    attempted: 1,
    disposition: outcome.success ? "admit" : "reject",
    reason: outcome.success ? "recipient-window-within-budget" : "recipient-window-budget-exceeded",
  });
}
