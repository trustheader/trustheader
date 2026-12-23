---
kind: guide
reader: user
---

# Resolve a blocklist finding

The opt-in `hygiene-blocklist` assessment checks observed sender addresses against
Spamhaus DQS. A `fail` finding means at least one observed address returned a malicious
reputation class. An `info` finding for the internal `dynamic-range` class is a Spamhaus
Policy Blocklist (PBL) signal, not a malicious classification. A `skipped` finding is
inconclusive and is never evidence that an address is clean.

The finding names each returned class, links its official process, and states what must be
resolved or documented before a request is worthwhile:

| Finding class | Process | What to resolve or retain first |
| --- | --- | --- |
| SBL | [Spamhaus Blocklist](https://www.spamhaus.org/blocklists/spamhaus-blocklist/) | Permanently resolve the abuse. Give the responsible network or hosting provider a description of what happened and how it was fixed so that provider can submit the removal request. |
| CSS | [Combined Spam Sources](https://www.spamhaus.org/blocklists/combined-spam-sources/) | Correct the cause. Check technical settings, logs, list hygiene, compromise, and associated domains; continuing detections can cause rapid re-listing. |
| XBL | [Reputation Checker](https://check.spamhaus.org/) | Stop the malicious behavior. Retain patch or rebuild records, malware-scan results, firewall changes, and outbound-abuse or mail-log evidence showing that the compromised device or abuse is resolved. Listings normally expire after the behavior stops. |
| DROP | [Don't Route Or Peer Lists](https://www.spamhaus.org/blocklists/do-not-route-or-peer/) | There is no separate DROP request or evidence path. Resolve the corresponding SBL issue and have its SBL record removed; the range then clears from DROP automatically. |
| PBL (`dynamic-range`) | [Reputation Checker](https://check.spamhaus.org/) and the [PBL policy](https://www.spamhaus.org/blocklists/policy-blocklist/) | Request an exclusion only for a static IP assigned to you that runs an outbound mail server with correct forward and reverse DNS and port 25 restricted to that server. Free-mail addresses cannot request removal; an end-user exclusion lasts one year and is reversed if spam resumes. |

The check reports only the classes currently supported by the DQS response contract. Other
codes, retired sources, and provider failures remain unavailable rather than being guessed
into a delisting class.
