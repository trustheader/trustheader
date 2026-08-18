# Adversarial ingest corpus

This directory contains six public-safe payloads for the anonymous report-ingest boundary:

| Entry                            | Representation          | Attack property                                                                   |
| -------------------------------- | ----------------------- | --------------------------------------------------------------------------------- |
| `billion-laughs`                 | compact XML             | ten-level entity expansion with a theoretical two-billion-byte result             |
| `external-entity`                | compact XML             | a `SYSTEM` entity pointing at the reserved `example.invalid` domain               |
| `zip-bomb`                       | deterministic generator | a small deflated member whose bounded result is larger than the reference ceiling |
| `deeply-nested-containers`       | deterministic generator | eight gzip containers wrapped around one small payload                            |
| `oversized-decompressed-payload` | deterministic generator | a bounded gzip result larger than the reference ceiling                           |
| `truncated-compressed-stream`    | deterministic generator | a valid gzip stream with part of its trailer removed                              |

The XML payloads are intentionally small. Binary payloads are generated at test time by
`generators.mjs`; no expanded archive or decompressed output is stored in git. The largest test
expansion is 256 KiB, which is deliberately bounded and safe for an integrity check.

## Tier B coverage

Every manifest entry now runs through the production payload-unwrapping boundary. The tests prove
bounded rejection before any payload can reach a report parser, and the repository gate runs that
coverage in CI. Wiring the decoder into the queue consumer is a later orchestration task; this
corpus does not claim that caller integration.
