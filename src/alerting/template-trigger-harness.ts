import { type AlertEmailTemplateKind, alertEmailTemplateKind } from "./email-templates";
import type { AlertDispatchRequest } from "./engine";
import type { FrozenAlertDigest } from "./maintenance";

/** Event types that select a designed incident email renderer. */
export const DESIGNED_ALERT_EVENT_TEMPLATES = {
  "new-sender": "new-sender",
  "aligned-pass-rate-regression": "compliance-regression",
  "dns-policy-downgrade": "policy-downgrade",
  "authentication-failure-spike": "failure-spike",
  "tls-delivery-failure": "tls-delivery",
  "tls-certificate-expired": "tls-delivery",
} as const satisfies Readonly<
  Record<string, Exclude<AlertEmailTemplateKind, "generic-alert" | "daily-digest">>
>;

export type DesignedAlertTemplate =
  (typeof DESIGNED_ALERT_EVENT_TEMPLATES)[keyof typeof DESIGNED_ALERT_EVENT_TEMPLATES];

/** The only templates an authenticated live trigger may request. */
export const NAMED_ALERT_TEMPLATE_IDENTIFIERS = [
  "new-sender",
  "compliance-regression",
  "policy-downgrade",
  "failure-spike",
  "tls-delivery",
  "daily-digest",
] as const;

export type NamedAlertTemplate = (typeof NAMED_ALERT_TEMPLATE_IDENTIFIERS)[number];

export interface AlertTemplateTriggerReceipt {
  readonly template: DesignedAlertTemplate | "daily-digest";
  readonly eventType: string;
  readonly at: string;
}

export type AlertTemplateTrigger =
  | { readonly kind: "event"; readonly event: AlertDispatchRequest }
  | { readonly kind: "digest"; readonly digest: FrozenAlertDigest };

/**
 * Delivers one already-real trigger through its selected designed renderer.
 * The caller supplies the data and closed-over delivery destination; this
 * function neither invents alert values nor accepts any address.
 */
export async function triggerDesignedAlertTemplate(options: {
  readonly template: NamedAlertTemplate;
  readonly trigger: AlertTemplateTrigger;
  readonly dispatch: (event: AlertDispatchRequest) => Promise<unknown>;
  readonly deliverDigest: (digest: FrozenAlertDigest) => Promise<unknown>;
  readonly now?: () => Date;
}): Promise<AlertTemplateTriggerReceipt> {
  const prepared = prepareOneTrigger(options.trigger, options, options.now ?? (() => new Date()));
  if (prepared.receipt.template !== options.template) {
    throw new Error(`trigger data does not select requested template ${options.template}`);
  }
  await prepared.deliver();
  return prepared.receipt;
}

/**
 * The live operator owns this harness. It accepts already-real event data and
 * delegates to the existing dispatch/digest seams; it never creates a sample
 * event and it is deliberately capped at the six designed messages.
 */
export async function runAlertTemplateTriggerHarness(options: {
  readonly triggers: readonly AlertTemplateTrigger[];
  readonly dispatch: (event: AlertDispatchRequest) => Promise<unknown>;
  readonly deliverDigest: (digest: FrozenAlertDigest) => Promise<unknown>;
  readonly now?: () => Date;
}): Promise<readonly AlertTemplateTriggerReceipt[]> {
  if (options.triggers.length !== 6) {
    throw new Error("the alert template trigger harness requires exactly six triggers");
  }
  const now = options.now ?? (() => new Date());
  const prepared = options.triggers.map((trigger) => prepareOneTrigger(trigger, options, now));
  const seen = new Set<string>();
  for (const { receipt } of prepared) {
    const identity = `${receipt.template}:${receipt.eventType}`;
    if (seen.has(identity)) {
      throw new Error(`duplicate designed alert trigger: ${identity}`);
    }
    seen.add(identity);
  }

  const receipts = prepared.map(({ receipt }) => receipt);
  const templates = new Set(receipts.map((receipt) => receipt.template));
  if (templates.size !== 6 || !templates.has("daily-digest")) {
    throw new Error("the alert template trigger harness did not cover all six templates");
  }

  for (const { deliver } of prepared) {
    await deliver();
  }
  return receipts;
}

function prepareOneTrigger(
  trigger: AlertTemplateTrigger,
  options: {
    readonly dispatch: (event: AlertDispatchRequest) => Promise<unknown>;
    readonly deliverDigest: (digest: FrozenAlertDigest) => Promise<unknown>;
  },
  now: () => Date,
): {
  readonly receipt: AlertTemplateTriggerReceipt;
  readonly deliver: () => Promise<unknown>;
} {
  const at = now();
  if (Number.isNaN(at.valueOf())) throw new Error("alert trigger timestamp is invalid");

  if (trigger.kind === "digest") {
    return {
      receipt: {
        template: "daily-digest",
        eventType: "daily-digest",
        at: at.toISOString(),
      },
      deliver: () => options.deliverDigest(trigger.digest),
    };
  }

  const expected = designedTemplateForEventType(trigger.event.eventType);
  if (expected === undefined) {
    throw new Error(
      `designed alert trigger ${trigger.event.eventType} would select the generic fallback`,
    );
  }
  const selected = alertEmailTemplateKind(trigger.event);
  if (selected !== expected) {
    throw new Error(
      `designed alert trigger ${trigger.event.eventType} selected ${selected}; generic fallback is not evidence`,
    );
  }
  return {
    receipt: {
      template: selected,
      eventType: trigger.event.eventType,
      at: at.toISOString(),
    },
    deliver: () => options.dispatch(trigger.event),
  };
}

function designedTemplateForEventType(eventType: string): DesignedAlertTemplate | undefined {
  if (!Object.hasOwn(DESIGNED_ALERT_EVENT_TEMPLATES, eventType)) {
    return undefined;
  }
  return DESIGNED_ALERT_EVENT_TEMPLATES[eventType as keyof typeof DESIGNED_ALERT_EVENT_TEMPLATES];
}
