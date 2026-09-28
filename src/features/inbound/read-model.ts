export interface ArcEvidence {
  readonly receivedAt: string;
  readonly authenticationResults: readonly string[];
  readonly seals: readonly string[];
  readonly listIdDomains: readonly string[];
  /** ARC-bearing and list copies are never inputs to observed posture. */
  readonly postureExclusion: "forwarded" | "list" | "forwarded-and-list";
}

/**
 * Every inbound read surface exposes this boundary with its stored evidence.
 * Rejected copies never reach the Worker, so the service has no full-flow
 * denominator and cannot derive a loss rate from its own rows.
 */
export const INBOUND_EVIDENCE_COVERAGE = Object.freeze({
  scope: "observed-copies-only",
  completeness: "incomplete",
  bias: "carried-sealed-chain-survival",
  rejectionBoundary: "before-worker",
  fullFlowDenominator: "unavailable",
  lossRate: "unavailable",
} as const);

export interface Correspondent {
  readonly domain: string;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  /** Number of copies still retained, not lifetime volume. */
  readonly volume: number;
  readonly verdictMix: {
    readonly pass: number;
    readonly fail: number;
    readonly none: number;
    readonly notAssessable: number;
  };
  readonly forwardedVolume: number;
  readonly listVolume: number;
  readonly firstContact: boolean;
  readonly arcEvidence: readonly ArcEvidence[];
}

export interface CorrespondentPosture {
  readonly assessedAt: string;
  readonly dmarcRecordValidity: "valid" | "absent" | "malformed" | "unavailable";
  readonly dmarcPolicyStrength: "none" | "quarantine" | "reject" | "unavailable";
  readonly mtaStsState: "enforced" | "testing" | "none" | "absent" | "malformed" | "unavailable";
  readonly score: number | null;
  readonly previousScore: number | null;
  readonly regressionDetected: boolean;
}

export interface InboundSignal {
  readonly id: string;
  readonly kind:
    | "self-spoof"
    | "lookalike"
    | "reply-to-mismatch"
    | "first-contact-surge"
    | "newly-registered"
    | "not-assessable";
  readonly subjectCorrespondentDomain: string;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly observedAt: string;
  /** Missing on pre-migration producer objects; the API always emits null instead. */
  readonly receivingChannelId?: string | null;
  readonly qualityState?: "assessable" | "not-assessable" | "unavailable";
}
