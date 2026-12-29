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
