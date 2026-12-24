import { budgetDecision, type IngestBudgetDecision } from "./budget";

export interface SmtpAdmissionLimiter {
  limit(input: {
    readonly key: string;
    readonly delta?: number;
  }): Promise<{ readonly success: boolean }>;
}

export interface SmtpAdmissionInput {
  readonly recipient: string;
  readonly sender: string;
  readonly maximum: number;
  readonly limiter: SmtpAdmissionLimiter;
}

export interface SmtpSenderSubBudget {
  readonly maximum: number;
  readonly delta: number;
}

const SENDER_SUB_BUDGET_DIVISOR = 4;
const textEncoder = new TextEncoder();

function normalizeSenderDomain(sender: string): string {
  let address = sender.trim();
  if (address.startsWith("<") && address.endsWith(">")) {
    address = address.slice(1, -1).trim();
  }
  if (address === "") return "__empty__";
  const separator = address.lastIndexOf("@");
  if (separator < 0) return "__invalid__";
  const domain = address
    .slice(separator + 1)
    .trim()
    .toLowerCase()
    .replace(/\.+$/u, "");
  if (
    domain === "" ||
    domain.length > 253 ||
    !domain
      .split(".")
      .every(
        (label) =>
          label.length > 0 &&
          label.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
      )
  ) {
    return "__invalid__";
  }
  return domain;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function smtpRecipientBudgetKey(recipient: string): Promise<string> {
  const normalized = recipient.trim().toLowerCase();
  return `smtp-recipient-v1:${await sha256Hex(`dmarc-reporties:smtp-recipient:v1:${normalized}`)}`;
}

export async function smtpRecipientSenderBudgetKey(
  recipient: string,
  sender: string,
): Promise<string> {
  const normalizedRecipient = recipient.trim().toLowerCase();
  const normalizedSenderDomain = normalizeSenderDomain(sender);
  const digest = await sha256Hex(
    `dmarc-reporties:smtp-recipient-sender:v1:${normalizedRecipient}\0${normalizedSenderDomain}`,
  );
  return `smtp-recipient-sender-v1:${digest}`;
}

/**
 * Derives a per-sender-domain sub-budget and weighted `delta` for the shared
 * rate-limiter binding so no single sender domain can consume a recipient's
 * full admission window.
 */
export function smtpSenderSubBudget(maximum: number): SmtpSenderSubBudget {
  if (!Number.isSafeInteger(maximum) || maximum < 1) {
    throw new Error("SMTP recipient-window limit must be a positive integer");
  }
  if (maximum === 1) {
    return { maximum: 1, delta: 1 };
  }
  const targetMaximum = Math.max(1, Math.floor(maximum / SENDER_SUB_BUDGET_DIVISOR));
  const delta = Math.ceil(maximum / targetMaximum);
  return {
    maximum: Math.ceil(maximum / delta),
    delta,
  };
}

export async function decideSmtpAdmission({
  recipient,
  sender,
  maximum,
  limiter,
}: SmtpAdmissionInput): Promise<IngestBudgetDecision> {
  if (!Number.isSafeInteger(maximum) || maximum < 1) {
    throw new Error("SMTP recipient-window limit must be a positive integer");
  }

  if (maximum > 1) {
    const senderBudget = smtpSenderSubBudget(maximum);
    const senderOutcome = await limiter.limit({
      key: await smtpRecipientSenderBudgetKey(recipient, sender),
      delta: senderBudget.delta,
    });
    if (!senderOutcome.success) {
      return budgetDecision({
        dimension: "smtp-message-count",
        scope: "recipient-window",
        maximum: senderBudget.maximum,
        attempted: 1,
        disposition: "reject",
        reason: "sender-domain-window-budget-exceeded",
      });
    }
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
