# Local seeded corpus

`test/fixtures/dx/seed.sql` is a fictional, example-shaped dataset. It serves the local
loopback Worker and the guarded staging Deploy seed; it must never be applied to production.
All domains end in `.invalid`, all IP addresses use the documentation range, and the names and
report addresses are synthetic. The staging seed checks the resolved resource names and
existing numeric IDs before applying the fixture, and its tenant insert preserves an existing
tenant name.

The staging seed also creates, through the product API, the state the deployed browser suite
needs on a freshly built environment: it waits for the corpus scheduled export to produce an
artifact and then pauses that schedule, and it enables one inbound channel when none is enabled.
Corpus reports carry fictional receipt evidence (size, digest, envelope sender) with no archived
bytes behind their keys, and assessment history holds two identical consecutive runs.

Set an isolated `DX_STATE_DIRECTORY`, run `just seed`, then `just run`. The local app wrapper
intercepts only its fixed JSON DoH answers
at `localhost:8791`; it never forwards DNS traffic. This lets SPF activity and DNS-policy coverage
prove their rendering paths without network dependence.

The marker pass is deliberately discriminating: it checks the authenticated API payloads of all
population-dependent consumers and fails if a named marker is absent. It is seeded-instance
evidence only, not a deployment proof.

```sh
export DX_STATE_DIRECTORY=.wrangler/wave25-seeded-corpus
just seed
just run
E2E_BASE_URL=http://127.0.0.1:8787 \
CF_ACCESS_CLIENT_ID=local \
CF_ACCESS_CLIENT_SECRET=local \
E2E_LOCAL_ACCESS_ASSERTION=synthetic-local-assertion \
npx playwright test --config e2e/playwright.config.mjs e2e/seeded-corpus.spec.mjs
```

## Consumer markers

| Consumer | Seeded marker and shape |
| --- | --- |
| MSS-0253 | `SEED-ARC-EVIDENCE`: forwarded source `192.0.2.53`, ARC override evidence, aligned DKIM pass and SPF fail, with a forwarder decision. |
| MSS-0254 | `Microsoft 365` on failing source `192.0.2.54`; this is a named platform attribution, not a comparison. |
| MSS-0255 | `_spf.used.example.invalid` matches retained traffic; `_spf.unused.example.invalid` has none-observed evidence. |
| MSS-0256 | `example.invalid` is at `p=reject` and has enumerable source-entity blockers. |
| MSS-0259 | `archive.example.invalid` is explicitly non-sending with a persisted locked posture and zero observed mail. |
| MSS-0262 | `example.invalid`, `inactive.example.invalid`, `waiting.example.invalid`, and `unavailable.example.invalid` expose complete, action-needed, waiting, and unavailable journey states. |
| MSS-0266 | `seed-rotate` has two immutable fingerprints; `seed-managed` is CNAME delegated to `selector.provider.example.invalid`. |
| MSS-0290 | `billing.example.invalid` has report and CT evidence; `orphan.uncovered.invalid` is a CT observation with no effective policy. |
| MSS-0292 | `Stopped Fictional Receiver` has historical cadence beyond its stopped threshold. |
| MSS-0265 | `SeedTestingB` correlates to current TLS-RPT data and includes a policy-attributable failure. |
| MSS-0311 | `seed-spoof-burst` clusters two observations for one fictional source network. |
| MSS-0308 | `archive.example.invalid` has registration state and no observed mail volume. |
| MSS-0321 | `SEED-DEPENDENCY-HARD-FAILURE` preserves a prior healthy dependency transition alongside a healthy dependency. |

The executable source of this table is `e2e/seeded-corpus.manifest.mjs`. Add a new consumer only
with a marker that would be absent from the empty/minimal seed; do not use a generic page heading
as proof of population.
