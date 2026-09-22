import type { BlocklistReputation } from "../assessment/checks/blocklist/types";

export interface BlocklistDelistingGuidance {
  readonly provider: string;
  readonly listName: string;
  readonly processUrl: string;
  readonly evidence: string;
}

function guidance(value: BlocklistDelistingGuidance): BlocklistDelistingGuidance {
  return Object.freeze(value);
}

/**
 * The blocklist check currently consumes Spamhaus DQS response classes only.
 * Keep this map exhaustive with BlocklistReputation so a new emitted class
 * cannot silently omit its operator remediation path.
 */
export const BLOCKLIST_DELISTING_GUIDANCE: Readonly<
  Record<BlocklistReputation, BlocklistDelistingGuidance>
> = Object.freeze({
  sbl: guidance({
    provider: "Spamhaus",
    listName: "Spamhaus Blocklist (SBL)",
    processUrl: "https://www.spamhaus.org/blocklists/spamhaus-blocklist/",
    evidence:
      "Permanently resolve the abuse first, then give the responsible network or hosting provider a description of what happened and how it was fixed so that provider can submit the removal request.",
  }),
  css: guidance({
    provider: "Spamhaus",
    listName: "Spamhaus Combined Spam Sources (CSS)",
    processUrl: "https://www.spamhaus.org/blocklists/combined-spam-sources/",
    evidence:
      "Correct the cause before requesting removal and be ready to show the relevant technical settings, logs, list hygiene, compromise checks, and associated-domain review; continued detection can cause rapid re-listing.",
  }),
  xbl: guidance({
    provider: "Spamhaus",
    listName: "Spamhaus Exploits Blocklist (XBL)",
    processUrl: "https://www.spamhaus.org/blocklists/exploits-blocklist/",
    evidence:
      "Stop the malicious behavior before using the Reputation Checker at https://check.spamhaus.org/. Retain patch or rebuild records, malware-scan results, firewall changes, and outbound-abuse or mail-log evidence showing that the compromised device or abuse is resolved; listings normally expire automatically once the behavior stops.",
  }),
  drop: guidance({
    provider: "Spamhaus",
    listName: "Spamhaus Don't Route Or Peer (DROP)",
    processUrl: "https://www.spamhaus.org/blocklists/do-not-route-or-peer/",
    evidence:
      "There is no separate DROP removal request or evidence path. DROP follows the corresponding SBL records: resolve the SBL issue and have that SBL record removed, after which the range clears from DROP automatically.",
  }),
  "dynamic-range": guidance({
    provider: "Spamhaus",
    listName: "Spamhaus Policy Blocklist (PBL; internal `dynamic-range` class)",
    processUrl: "https://www.spamhaus.org/blocklists/policy-blocklist/",
    evidence:
      "Use the Reputation Checker at https://check.spamhaus.org/ only when this is a static IP assigned to you that runs an outbound mail server, has correct forward and reverse DNS, and restricts port 25 to that server. Free-mail addresses cannot request removal; an end-user exclusion lasts one year and is reversed if spam resumes.",
  }),
});
