import {
  record,
  validateAllowedKeys,
  validateRequiredDomain,
  validateRequiredString,
} from "./protocol";

export interface McpPromptDefinition {
  readonly name: string;
  readonly description: string;
  readonly arguments: readonly {
    readonly name: string;
    readonly description: string;
    readonly required: boolean;
  }[];
}

export const MCP_PROMPTS: readonly McpPromptDefinition[] = Object.freeze([
  Object.freeze({
    name: "triage-dmarc-failures",
    description:
      "Structured read-only workflow to triage DMARC alignment failures for a monitored domain.",
    arguments: Object.freeze([
      Object.freeze({
        name: "policyDomain",
        description: "Monitored domain to triage.",
        required: true,
      }),
    ]),
  }),
  Object.freeze({
    name: "assess-enforcement-readiness",
    description:
      "Structured read-only workflow to evaluate DMARC enforcement readiness and blocking senders for a monitored domain.",
    arguments: Object.freeze([
      Object.freeze({
        name: "policyDomain",
        description: "Monitored domain to assess for enforcement readiness.",
        required: true,
      }),
    ]),
  }),
  Object.freeze({
    name: "investigate-spoof-incident",
    description:
      "Structured read-only workflow to investigate a spoof incident, corroborate evidence, and recommend containment steps.",
    arguments: Object.freeze([
      Object.freeze({
        name: "incidentId",
        description: "Identifier of the spoof incident to investigate.",
        required: true,
      }),
    ]),
  }),
]);

export const KNOWN_PROMPT_NAMES = new Set(MCP_PROMPTS.map((item) => item.name));

export type PromptGetResult =
  | {
      readonly ok: true;
      readonly auditTarget: string;
      readonly result: {
        readonly description: string;
        readonly messages: readonly [
          {
            readonly role: "user";
            readonly content: { readonly type: "text"; readonly text: string };
          },
        ];
      };
    }
  | {
      readonly ok: false;
      readonly auditTarget: string;
      readonly code: number;
      readonly message: string;
    };

export function getMcpPrompt(params: unknown): PromptGetResult {
  const obj = record(params);
  if (obj === null) {
    return {
      ok: false,
      auditTarget: "unknown",
      code: -32602,
      message: "Invalid params: expected an object with 'name'.",
    };
  }
  const keysError = validateAllowedKeys(obj, ["name", "arguments"]);
  if (keysError !== null) {
    return { ok: false, auditTarget: "unknown", code: -32602, message: keysError };
  }
  const nameCheck = validateRequiredString(obj.name, "name", 64);
  if (!nameCheck.ok) {
    return { ok: false, auditTarget: "unknown", code: -32602, message: nameCheck.error };
  }
  const promptName = nameCheck.value;
  if (!KNOWN_PROMPT_NAMES.has(promptName)) {
    return {
      ok: false,
      auditTarget: "unknown",
      code: -32602,
      message: `Unknown prompt '${promptName}'.`,
    };
  }

  const rawArgs = obj.arguments === undefined ? {} : record(obj.arguments);
  if (rawArgs === null) {
    return {
      ok: false,
      auditTarget: promptName,
      code: -32602,
      message: "Invalid parameter 'arguments': expected an object.",
    };
  }

  if (promptName === "triage-dmarc-failures") {
    const argKeysError = validateAllowedKeys(rawArgs, ["policyDomain"]);
    if (argKeysError !== null) {
      return { ok: false, auditTarget: promptName, code: -32602, message: argKeysError };
    }
    const domain = validateRequiredDomain(rawArgs.policyDomain, "policyDomain");
    if (!domain.ok) {
      return { ok: false, auditTarget: promptName, code: -32602, message: domain.error };
    }
    return {
      ok: true,
      auditTarget: promptName,
      result: {
        description: `Triage DMARC alignment failures for ${domain.value}.`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Investigate DMARC alignment failures for ${domain.value} using only read-only MCP tools:`,
                `1. Call get_domain_posture({ policyDomain: "${domain.value}" }) to inspect verification state, current DMARC policy, and hosted SPF/MTA-STS/BIMI state.`,
                `2. Call list_reports({ policyDomain: "${domain.value}", limit: 10 }) and inspect recent aggregate or failure reports with get_report_detail({ reportId }).`,
                `3. For failing sending sources, call get_source_detail({ sourceIp }) to review PTR/ASN attribution, forwarding indicators, and operator decisions.`,
                `4. Call list_assessments({ policyDomain: "${domain.value}", limit: 5 }) and get_assessment_findings({ runId }) to correlate DNS misconfigurations.`,
                `5. Summarise the root causes (unaligned legitimate senders, forwarding, or suspected spoofing) and recommend specific operator actions without making mutations.`,
              ].join("\n"),
            },
          },
        ],
      },
    };
  }

  if (promptName === "assess-enforcement-readiness") {
    const argKeysError = validateAllowedKeys(rawArgs, ["policyDomain"]);
    if (argKeysError !== null) {
      return { ok: false, auditTarget: promptName, code: -32602, message: argKeysError };
    }
    const domain = validateRequiredDomain(rawArgs.policyDomain, "policyDomain");
    if (!domain.ok) {
      return { ok: false, auditTarget: promptName, code: -32602, message: domain.error };
    }
    return {
      ok: true,
      auditTarget: promptName,
      result: {
        description: `Assess DMARC enforcement readiness for ${domain.value}.`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Evaluate whether ${domain.value} is ready to advance its DMARC enforcement policy using only read-only MCP tools:`,
                `1. Call get_rollout_readiness({ policyDomain: "${domain.value}" }) to check the current rollout stage, 30-day observation window, blockers, and blocking senders.`,
                `2. Call get_domain_posture({ policyDomain: "${domain.value}" }) and list_pending_changes({ policyDomain: "${domain.value}" }) to check pending DNS changes and verification state.`,
                `3. Call list_assessments({ policyDomain: "${domain.value}", limit: 3 }) and get_assessment_findings({ runId }) to verify SPF, DKIM, and DMARC syntax and alignment checks.`,
                `4. Call get_ingest_diagnostics({}) to confirm reporting pipeline health and ensure missing reports are not masking active senders.`,
                `5. Deliver a clear go/no-go recommendation listing every remaining blocker and the exact remediation steps required before advancing policy.`,
              ].join("\n"),
            },
          },
        ],
      },
    };
  }

  const argKeysError = validateAllowedKeys(rawArgs, ["incidentId"]);
  if (argKeysError !== null) {
    return { ok: false, auditTarget: promptName, code: -32602, message: argKeysError };
  }
  const incidentId = validateRequiredString(rawArgs.incidentId, "incidentId", 128);
  if (!incidentId.ok) {
    return { ok: false, auditTarget: promptName, code: -32602, message: incidentId.error };
  }
  return {
    ok: true,
    auditTarget: promptName,
    result: {
      description: `Investigate spoof incident ${incidentId.value}.`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Investigate spoof incident ${incidentId.value} using only read-only MCP tools:`,
              `1. Call get_incident({ incidentId: "${incidentId.value}" }) to inspect incident status, source IP/network, evidence observations, and timeline.`,
              `2. Call get_source_detail({ sourceIp }) for the incident's source IP to verify attribution, prior observations, forwarding signals, and current operator decision.`,
              `3. For each affected policyDomain in the evidence summary, call get_domain_posture({ policyDomain }) and get_rollout_readiness({ policyDomain }) to determine whether receivers are quarantining or rejecting the spoofed mail.`,
              `4. Call list_alert_history({ policyDomain }) to check related alerts and correlate report IDs with get_report_detail({ reportId }).`,
              `5. Summarise the threat scope, whether the source could be an unconfigured legitimate sender or active spoofing, and recommended operator containment actions.`,
            ].join("\n"),
          },
        },
      ],
    },
  };
}
