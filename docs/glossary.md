---
description: The words TrustHeader uses for tenants, domains, sources, decisions, alerts and channels, and the words to avoid.
kind: reference
reader: user
---

# Glossary

This page fixes one word for each idea in the console, the API and the documentation. Table and
field names keep their own spelling, so the last column says where each idea lives in the code.

## Tenants and domains

| Term | Meaning | Do not say | In the code |
|---|---|---|---|
| **Tenant** | The owner of a set of domains, reports and settings. Every stored row belongs to one. | account, customer | `tenant` |
| **Monitored domain** | A domain that you added to TrustHeader. | managed domain | `monitored_domain` |
| **Policy domain** | The domain that a report or an assessment is about, taken from the published policy. | report domain | `report.policy_domain` |
| **Reporter** | The organisation that sent a report. | receiver, provider | `report.reporter_org`, `report.reporter_email` |

## Sources and decisions

| Term | Meaning | Do not say | In the code |
|---|---|---|---|
| **Source** | A sending service with a name, and the addresses that belong to it. Say **named source** when an address could be meant. | sender entity | `source_entity`; the API path is `/api/v1/source-entities` |
| **Source address** | One IP address that sent mail for a policy domain. | source, on its own | `source`, `source_entity_address` |
| **Network-named source** | A source known only by its network. Unrelated senders can share it, so **authorized** does not reach its addresses. **Forwarder** and **unauthorized** do. | weak source | `source_entity.weak = 1`, attribution `asn-weak` |
| **Source decision** | What you decided about a source or a source address. It is one of the five words below. | classification, approval, verdict | `src/features/sources/effective-decision.ts` |
| **Uncategorized** | Nobody has decided yet. | unreviewed, unclassified | stored for an address as `unreviewed` |
| **Authorized** | An expected sender. | approved | stored for an address as `approved` |
| **Forwarder** | It relays mail for another sender. | third-party | stored for an address as `third-party` |
| **Unauthorized** | It may not send for your domains. | rejected | `unauthorized` in both tables |
| **Suspicious** | It looks wrong and needs investigation. Only a named source can have it, and its addresses read as **uncategorized**. | malicious | `source_entity_decision` |
| **Source classification** | What the evidence suggests about a source address. It is a guess and not a decision. | source decision | `SourceClassification` in `src/features/sources/model.ts` |
| **Correspondent** | A domain that sends mail to you, seen in inbound analysis. | source | `correspondent` |

The five decision words are spelt the same on screen, in the API and here. [Sending
sources](operators/sources.md) says what each decision changes. An address can also carry the tag
`sender-onboarding:needs-investigation`. That is a reminder and not a decision, so the address itself
stays **uncategorized**.

## Assessments

| Term | Meaning | Do not say | In the code |
|---|---|---|---|
| **Assessment run** | One pass of the checks over a domain's DNS records. | scan, audit | `assessment_run` |
| **Check** | One rule that an assessment run applies. | test | `Check` in `src/shared/types.ts` |
| **Finding** | The result of one check in one run. | issue, alert | `assessment_finding` |

## Reports and ingest

| Term | Meaning | Do not say | In the code |
|---|---|---|---|
| **Failure report** | A DMARC report about one message that failed authentication. | forensic report, ingest failure | `dmarc_failure_report` |
| **Ingest failure** | A payload that arrived but could not be stored as a report. | failure report | `ingest_triage` |
| **Ingest receipt** | The log row for one payload that reached ingest, and the stages it passed. | receipt, on its own | `ingest_receipt_event` |
| **Receipt evidence** | What was recorded about a stored report when it arrived, such as its size and digest. | ingest receipt | **Review receipt evidence** on the Reports page |
| **Inbound copy receipt** | The record that stops one inbound message from being counted twice. | ingest receipt | `inbound_original_receipt` |

## Alerts and channels

| Term | Meaning | Do not say | In the code |
|---|---|---|---|
| **Alert** | One event raised by an alert rule. | finding, incident | `alert_event` |
| **Spoof incident** | A tracked case of a source address that appears to impersonate your domain. | alert | `spoof_incident` |
| **Delivery channel** | Where alerts, digests and scheduled exports go: email, webhook, Slack or Teams. | channel, on its own; alert channel | `alert_channel`; the API path is `/api/v1/alerts/channels` |
| **Receiving channel** | The private address that copies of your inbound mail arrive at. | channel, on its own; inbound channel | `inbound_channel_v2` |
