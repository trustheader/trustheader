import type { AccessRole } from "../../security/roles";

export type ChatPlatform = "slack" | "teams";
export type ChatOperationKind =
  | "query-posture"
  | "acknowledge-alert"
  | "approve-change"
  | "decline-change";
export type ChatTerminalOutcome = "succeeded" | "denied" | "failed";

export type ChatOperation =
  | { readonly kind: "query-posture"; readonly policyDomain: string }
  | { readonly kind: "acknowledge-alert"; readonly alertId: string }
  | { readonly kind: "approve-change"; readonly changeId: string }
  | { readonly kind: "decline-change"; readonly changeId: string };

export interface ChatIdentityResolution {
  readonly tenantId: string;
  readonly accessEmail: string;
  readonly role: AccessRole;
}

export interface ChatIdentityCapability {
  resolve(input: {
    readonly platform: ChatPlatform;
    readonly installationId: string;
    readonly userId: string;
  }): Promise<ChatIdentityResolution | null>;
}

export interface ChatAuditEvent {
  readonly actor: string;
  readonly method: "POST";
  readonly routePath: "/integrations/slack" | "/integrations/teams";
  readonly pathParams: Readonly<Record<string, string>>;
  readonly outcome: number;
  readonly at: string;
}

export interface ChatAuditRecorder {
  record(event: ChatAuditEvent): Promise<void>;
}

export type ChatSecurityEventKind = "rejection" | "replay";

export interface ChatSecurityEvent {
  readonly kind: ChatSecurityEventKind;
  readonly tenantId: string;
  readonly platform: ChatPlatform;
  readonly routePath: "/integrations/slack" | "/integrations/teams";
  readonly actor: string;
  readonly operation: ChatOperationKind | null;
  readonly reason: string;
  readonly outcome: number;
  readonly replayKey: string | null;
  readonly occurredAt: string;
}

export interface ChatSecurityEventRecorder {
  record(event: ChatSecurityEvent): Promise<void>;
}

export type ChatProductDetail =
  | {
      readonly kind: "posture";
      readonly policyDomain: string;
      readonly score: number | null;
      readonly grade: string | null;
      readonly outcome: "complete" | "partial" | "failed" | "unknown";
      readonly finishedAt: string | null;
      readonly latestAttemptFailedAt?: string;
    }
  | {
      readonly kind: "alert-acknowledgement";
      readonly alertId: string;
      readonly acknowledgedAt: string;
      readonly acknowledgedBy: string;
      readonly firstAcknowledgement: boolean;
    }
  | {
      readonly kind: "pending-change-decision";
      readonly changeId: string;
      readonly decision: "approve" | "decline";
    };

export interface ChatProductResult {
  readonly status: "ok" | "not-found" | "unavailable";
  readonly detail?: ChatProductDetail;
}

export interface ChatProductCapabilities {
  queryPosture(input: {
    readonly tenantId: string;
    readonly policyDomain: string;
    readonly actor: string;
  }): Promise<ChatProductResult>;
  acknowledgeAlert(input: {
    readonly tenantId: string;
    readonly alertId: string;
    readonly actor: string;
  }): Promise<ChatProductResult>;
  decidePendingChange(input: {
    readonly tenantId: string;
    readonly changeId: string;
    readonly decision: "approve" | "decline";
    readonly actor: string;
  }): Promise<ChatProductResult>;
}

export interface ChatReplayReservation {
  readonly reserved: boolean;
  readonly priorOutcome: ChatTerminalOutcome | null;
}

export interface ChatThreadStateStub {
  reserveCallbackReplay(replayKey: string): Promise<ChatReplayReservation>;
  completeCallbackReplay(
    replayKey: string,
    outcome: ChatTerminalOutcome,
  ): Promise<ChatTerminalOutcome>;
  reserve(input: {
    readonly replayKey: string;
    readonly operation: ChatOperationKind;
    readonly opaqueProductId: string | null;
    readonly messageReference: string;
  }): Promise<ChatReplayReservation>;
  complete(replayKey: string, outcome: ChatTerminalOutcome): Promise<ChatTerminalOutcome>;
}

export interface ChatThreadStateNamespace {
  getByName(name: string): ChatThreadStateStub;
}

export interface VerifiedTeamsToken {
  readonly serviceUrl: string;
  readonly endorsements: readonly string[];
}

export type TeamsTokenVerifier = (input: {
  readonly token: string;
  readonly audience: string;
  readonly now: Date;
}) => Promise<VerifiedTeamsToken>;

export interface TeamsReplyCapability {
  reply(input: {
    readonly serviceUrl: string;
    readonly conversationId: string;
    readonly activityId: string;
    readonly text: string;
  }): Promise<{ readonly status: "sent" | "unavailable" }>;
}

export interface ChatCallbackDependencies {
  readonly now?: () => Date;
  readonly slackSigningSecret?: string;
  readonly teamsAppId?: string;
  readonly teamsJwtAudience?: string;
  readonly verifyTeamsToken?: TeamsTokenVerifier;
  readonly teamsReplies?: TeamsReplyCapability;
  readonly identities: ChatIdentityCapability;
  readonly audit: ChatAuditRecorder;
  readonly securityEvents: ChatSecurityEventRecorder;
  readonly threads: ChatThreadStateNamespace;
  readonly product: ChatProductCapabilities;
}
