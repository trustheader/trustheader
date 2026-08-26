export interface ArcEvidence {
  readonly receivedAt: string;
  readonly authenticationResults: readonly string[];
  readonly seals: readonly string[];
  readonly listIdDomains: readonly string[];
}

export interface Correspondent {
  readonly domain: string;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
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
    | "not-assessable";
  readonly subjectCorrespondentDomain: string;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly observedAt: string;
}
