# Handoff: TrustHeader — DMARC Monitoring App

> **Archived web designs.** The screen layouts and style guidance below belong to the previous console.
> See the [design references](../README.md) for the current Orbit v3 implementation and the scope of this export.

## Overview
TrustHeader is a DMARC/TLS-RPT monitoring tool (repo: `trustheader/trustheader`). This bundle covers 9 screens plus 6 notification emails, styled against the m7kni design system. Backend: Cloudflare Workers, D1, R2, Analytics Engine, Queues.

The application is served from `trustheader.app`; `trustheader.com` is the separate marketing site and out of scope for this bundle.

## About the Design Files
The files here are **design references built in HTML** (a proprietary component format that renders live in a design tool) — not production code to copy directly. Recreate them in the target codebase's actual stack (the repo's client is React/JSX per `src/client/*.jsx`) using its existing patterns. Treat every inline style value below as the spec; the DC markup itself is not meant to ship.

## Fidelity
**High-fidelity.** Exact colors, type, spacing and copy are final. Numbers in tables/stat cards are illustrative sample data (see "Data contracts" below for what's real vs. what needs new instrumentation) — the layout and formatting they demonstrate is not.

---

## Repo mapping (trustheader/trustheader, branch main)
The design source is a separate tool; the implementation target is this repo. Exact files each screen was grounded in, so there's no rediscovery work:

| Screen / email | Repo source |
| --- | --- |
| Overview.dc.html | `src/features/overview/{model,projection,repository,overview.jsx}` (implemented), `src/client/app-shell.jsx` |
| Domains.dc.html | `src/client/domain-management.jsx`, `src/domains/{records,snapshot,verification}.ts`, `src/dns/authorization-publisher.ts` |
| Reports.dc.html | `src/features/reports/{models,projections,repository,views}.*` |
| Assessments.dc.html | `src/features/assessments/{types,assessment-surface,projection}.*` |
| Sources.dc.html | `src/features/sources/{model,source-inventory,source-drilldown}.*`, `src/client/sources.jsx`, `src/alerting/evaluators/new-sender.ts` |
| TLS.dc.html | `src/features/tls/{analytics-model,analytics-view}.*`, `src/analytics/certificate-health.ts` |
| Rollout.dc.html | board task `MSS-0125` (milestone m-8, guided policy rollout) |
| Alerts.dc.html | **Implemented server-side** — `src/client/alerts.jsx`, `src/api/{alerts,alert-store}.ts`, `src/alerting/{engine,rules,evaluation,channels,channel-target,email-templates}.ts`, `src/alerting/evaluators/*` (5 rule types incl. `ingest-health.ts`), board task `MSS-0115` to `mss-0121` |
| Diagnostics.dc.html | board task `MSS-0041` (parked/To Do), `MSS-0011` (OTLP→Grafana/Tempo, done), `MSS-0017` (structured logging + error taxonomy, done) |
| All 7 notification emails | `src/alerting/email-templates.ts` (implemented — this is the literal render code, not a backlog target), plus `.github/tracker/history/doc-0004` for voice/contract |
| Message-level numbers (Reports/Assessments/Sources/TLS) | `src/storage/analytics.ts` — see Data contracts below |
| Domain verification pills (Domains/Overview) | `.github/tracker/history/doc-0004` §9.1 `DomainHealth`, `src/api/domains.ts` |

Other load-bearing repo references: `.github/tracker/history/doc-0004 - Email-security-domain-contract.md` is the canonical API/type contract (read before changing any shape above); `.github/tracker/history/doc-0005 - Cloudflare-Workers-design-rules.md` covers platform constraints (fail-open/closed, health-check rules); the repository's GitHub issues hold the tracked tasks if a screen needs a source not listed here (a board id such as `MSS-0042` resolves with `just issue MSS-0042`).

---

## Global shell (applies to all 9 screens)

**Layout**: root is `display:flex; height:100vh; overflow:hidden` — a fixed-width sidebar plus a scrollable main column. No responsive breakpoints are modeled (see "Responsive behavior" below).

**Sidebar** — `<aside>`, width `15rem` (240px), fixed, `display:flex; flex-direction:column`, full height, `background:linear-gradient(180deg, var(--color-sidebar-top) 0%, var(--color-sidebar) 100%)`, text `#fff`.
- Brand header: `3.5rem` tall, `0 1.25rem` padding. 2rem icon tile (`--radius:0.5rem`, bg `--color-accent-product-light`) with Lucide `shield-check` (18px, color `--color-accent-product`) + "TrustHeader" wordmark (0.9375rem/700/-0.01em). Stays the generic glyph rather than bespoke artwork — matches the design system's own project-icon convention (Lucide glyph in an accent tile, no repository carries bespoke artwork).
- Nav: `flex:1; overflow-y:auto`, `0.75rem` padding, `1.25rem` gap between groups. Group label: 10px/600/uppercase/0.1em tracking, `rgba(255,255,255,0.4)`. Item: flex row, `0.75rem` gap, `0.5rem` radius, `0.5rem 0.75rem` padding, 0.875rem/500, Lucide icon 18px. **Inactive**: `rgba(255,255,255,0.7)` text, no bg. **Active**: `#fff` text, bg `var(--color-sidebar-active)`. No hover state is hand-coded in these mocks — add `background:var(--color-sidebar-hover)` on hover per the design system spec before shipping.
- Groups, in order: **Monitoring** (Overview, Domains, Reports, Assessments, Sources, TLS delivery) → **Policy** (Rollout & enforcement) → **Automation** (Alerts & notifications) → **Platform** (Diagnostics).
- Footer: border-top `--color-sidebar-border`, `1rem` padding, Avatar (sm, 28px) + "Operator" (0.875rem/500/#fff) + "Signed in via Access" (0.75rem, 40%-white) — the app has no user directory (single-tenant, Cloudflare Access-gated), so this is generic by design, not a placeholder name.

**Main column** — `flex:1; min-width:0; overflow-y:auto`.
- Sticky top bar: `3rem` tall, `border-bottom:1px solid var(--color-border)`, `background:color-mix(in oklab, var(--color-surface) 80%, transparent); backdrop-filter:blur(6px)`. Inner row capped `max-width:72rem`, centered, `0 1.5rem` padding: breadcrumb nav left ("TrustHeader" link `→` chevron-right 14px `→` current page, `0.875rem`), theme-toggle + search-trigger right. Theme control: bordered pill with a `sun`/`moon` icon (14px) plus a native System/Light/Dark `<select>` — matches `app-shell.jsx`'s select-based picker exactly, not a toggle button. Search trigger is decorative (no working command palette): search icon 14px + "Search..." + `Kbd` showing "⌘K".
- Content column: `max-width:72rem; margin:0 auto; padding:2rem 1.5rem 4rem`.

**Typography scale**: H1 `1.5rem/2rem/700/-0.02em`. Page-level section H2 `1.0625rem/600` (no rule, `margin-top:2rem` between sections). Card-grid mini-header (e.g. each SPF/DKIM/DMARC/MTA-STS tile) `0.9375rem/700` **with** `border-bottom:1px solid var(--color-border); padding-bottom:0.5rem`. Body `0.875rem`/`0.8125rem`. Meta/caption `0.75rem`. Eyebrow label `0.75rem/600/uppercase/0.06em`, color `--color-muted`. Mono (`var(--font-mono)`, JetBrains Mono) for IPs, DNS record values, scores, error codes.

**Spacing rhythm**: `2rem` between stacked major panels/sections. `1.75rem` after a page header block or a stat-card grid. `1rem` gap inside card/stat grids. `0.875rem` padding inside list rows. Card padding `1.25–1.75rem`; flush/table panels have no padding (the table/rows carry their own `0.875rem 1.25rem`).

**Components** (all from the DS bundle, mounted via `x-import component-from-global-scope="M7kniDesignSystem_441c86.<Name>"`): `Panel` (default = padded card; `variant="flush"` = no padding, for tables/lists), `Button` (`primary`/`secondary`/`ghost`/`destructive`), `StatCard`, `Icon`, `Badge`/inline status pills (hand-built pill markup: `border-radius:999px`, dot + label, tinted bg + solid text — success/warn/ember/accent, or `--color-canvas-deep`/`--color-ink-faint` for a neutral "Pending"/"Unavailable"), `Tabs`, `Stepper`, `EmptyState`, `Avatar`, `Kbd`, `TextField`, `Select`, `Toggle`, `Chart` (SVG line preview; real build wires ECharts via `echartsTheme()`).

**Theme**: each screen's logic holds `state.theme` (`'light'|'dark'`), toggled by the header button, applied as a `dark` class on the root div. All color values are CSS custom properties (`tokens/colors.css`), which fully repoint under `.dark` — verified rendering correctly (screenshotted) on Overview and Diagnostics; holds on every other screen since none use hardcoded hex.

**Navigation**: sidebar/breadcrumb links are plain `<a href>` — full page loads between screens in this prototype. In a real SPA, swap for router `Link`s, deriving the active-state highlight from the current route rather than a hardcoded per-file class.

## Responsive behavior
Not modeled in the mocks — every screen is built desktop-only, fixed at the shell width above. Intent has since been decided for a real build:
- **≥1024px**: as designed.
- **<1024px**: the 240px sidebar collapses behind a control in the top bar (hamburger toggle, overlay/drawer) — the design system's own documented pattern for narrow viewports.
- **Below that**: no bespoke mobile layouts. Wide content (stat-card rows, multi-column grids, tables) keeps its designed shape and scrolls horizontally inside its own container rather than reflowing or stacking.
- This is an internal ops tool used by one operator; sidebar-collapse plus horizontal scroll, with no dedicated mobile layout, is a deliberate scope call, not a placeholder.

## State management (cross-cutting)
The only state modeled today is `theme` and, where a screen has tabs, the active `tab` id — everything else is static sample markup. For a real build, each screen needs a `loading → success/empty/error` fetch state machine using the DS's own `Skeleton` / `EmptyState` / `ErrorState` components: skeletons shaped like the real content, a spinner only inside a button, loading indicators always inside the panel they stand in for (never loose on the canvas), and empty/error copy in the app's established voice — plain, says what happened and what to do next in one breath (e.g. "No duplicates found yet. Run analysis from the Dashboard." is the pattern to match, not a generic "No data"). Domains.dc.html's "Add a domain" form and Sources.dc.html's disabled action buttons are the two places closest to a real mutation — build their optimistic/error/confirm flows first.

---

## Screens

### 1. Overview.dc.html
**Purpose**: landing dashboard. **Note**: the file shows two states stacked with "Review · State A/B" eyebrow labels for design review only — a real build shows exactly one, chosen by whether any domain is verified.
- **State A (empty/first-run)**: H1 "Start by adding a monitored domain" + body copy. 3-step `Stepper` (Add domain / Publish records / Wait for reports). Panel "Set up reporting" — numbered 3-step list + primary "Add a monitored domain" button → `Domains.dc.html`. Full-width `EmptyState` (icon `database`, title "No reports yet").
- **State B (populated)**: H1 "Overview" + meta line ("4 domains monitored · newest report 12 minutes ago"). 4 `StatCard`s matching `OverviewModel` exactly: Domains monitored (4), Messages observed 30d (182,400), Aligned pass rate 30d (97.8%, trend up "+1.2 pts vs prior 30 days"), Sending sources 30d (128) — no "Open alerts" stat; alerts only ever appear in the activity feed, never as a dashboard tally. Two-column row (1.15fr/1fr): flush Panel "Domains needing attention" using the real 4-state vocabulary (`action-needed`/ember, `could-not-check`/warn, `stale`/warn, `unchecked`/neutral — never "Mismatch"/"Review"/"Pending"): northwind.example "Action needed", fabrikam.example "Could not check", contoso.example "Not checked"; and flush Panel "Recent activity" (3 `ListRow`s — only `kind: 'alert'|'assessment'` items are real; a digest send is never a `recentActivity` entry). Full-width Panel with a 72px `Chart` ("Aligned pass rate, all domains") + legend footer (dot + "Aligned pass rate" + "92% → 97.8%").
- **States**: loading → Skeleton StatCards + Skeleton rows. Error → `ErrorState` if the aggregate query fails.
- **Interactions**: "Add a monitored domain" → Domains.dc.html. "Needing attention" rows link to that domain's detail. Activity rows are read-only.

### 2. Domains.dc.html
**Purpose**: add/manage monitored domains; per-domain DNS record detail and verification.
- H1 "Monitored domains" + subtitle + ghost "Refresh" button.
- Two-column grid (0.9fr/1.1fr): left Panel "Add a domain" (TextField "Monitored domain", placeholder `your-domain.example`; 2 radio-style ingest-mode cards — "Central routing" selected/accent-bordered, "Per-domain routing" unselected — each with title + description; full-width primary "Add domain"). Right flush Panel "Monitored domains" list, 4 rows: acme.example (Verified/success), northwind.example (Mismatch/ember, `--color-accent-subtle` row bg — the one being drilled into), contoso.example (Pending/neutral), fabrikam.example (Verified/success).
- Full-width Panel "DNS records for northwind.example" (1.75rem padding): header (title + "Reports are sent to `r-9f4k2p@reports.trustheader.example`" + ember pill "Action needed · checked 8 minutes ago"), then a canvas-tinted "Edit monitored domain" block — ingest-mode select + active checkbox + "Preview changes" — expanded to show the real preview-before-apply shape from `domain-management.jsx`: current/resulting report address, whether the address changes, the exact required DNS record diff, an acknowledgement checkbox gating "Apply changes" whenever ingest mode changes. Build this as a real preview round-trip (PATCH with `preview:true`, then again without it) — don't apply on the first submit. Then two bordered 1.1rem record blocks: `_dmarc.northwind.example` TXT (ember "Does not match" pill, Type/Value/Published-by rows, "Copy value" secondary button, red line showing what DNS currently returns) and `northwind.example._report._dmarc.reports.trustheader.example` TXT (success "Published" pill). Canvas-tinted "Still to publish" callout. Action row: primary "Verify DNS now", destructive "Remove domain" + a reassurance line (removal stops new reports; already-ingested data stays in the permanent archive under standard retention).
- **States**: no domains → list Panel becomes `EmptyState`. Loading → Skeleton rows/record blocks. Verify failure → inline error under the button ("The sync could not be started. Please try again." — matches the app's established error voice).
- **Interactions**: submitting "Add domain" adds a row and should focus its DNS-record detail. Clicking a row swaps the detail panel to that domain. "Verify DNS now" re-checks and updates the pill/timestamp. "Remove domain" is destructive — add a `ConfirmDialog` restating the reassurance copy before it fires (not in the mock, needed before ship).

### 3. Reports.dc.html
**Purpose**: browse ingested reports for one domain (sample data is scoped to acme.example).
- H1 "Reports" + subtitle. 4 `StatCard`s: Reports ingested 30d (187), Records processed (28,109), Unresolved payloads (2), Failure reports 30d (0). `Tabs`: "Ingested reports" / "Alignment & volume" / "Needs triage".
- **Ingested reports**: filter Panel (TextField "Reporter", Select "Report type", static "Last 30 days" period display, secondary "Apply filters" — decorative, not wired) + flush Panel table: Reporter·type / Period·received / Warnings / Authenticity confidence pill (High=success, Medium=warn, Low=ember) / Archive (ghost "Download", or a muted note like "Archive expired before indexing"). 5 rows: google.com, outlook.com, yahoo.com, mail.fabrikam-vendor.example, amazonses.com.
- **Alignment & volume**: Panel with an exact pass-rate explainer paragraph + "Aligned mechanism" table (Both/DKIM-only/SPF-only/Neither/Unknown, with counts/share/DMARC result) + flush Panel "Top sending sources" table (IP+provider, messages, aligned pass/fail, pass rate; a rolled-up "42 additional sources" row).
- **Needs triage**: flush Panel "Unknown and unparsed payloads" — 2 rows (mono error code + received-time + explanation + "Reprocessing: pending/resolved") + a Panel reassuring that zero failure reports is normal (most providers don't send them).
- **States**: empty table → `EmptyState` ("No reports yet for the selected filters" style). Needs-triage empty → `EmptyState` ("Nothing to triage"). Loading → Skeleton StatCards + table rows.
- **Interactions**: tab switch is client-state. "Apply filters" should re-query — not wired in the mock. "Download" fetches the raw archived report object.

### 4. Assessments.dc.html
**Purpose**: DNS/authentication posture assessment for one domain (fabrikam.example in the mock), with history and DKIM selector health.
- Eyebrow pill "Domain posture" (violet/`--color-accent-product` tint) + H1 domain name + subtitle.
- Score Panel: large mono score "78.40 / 100 · Grade C" + ember pill "−12.80 vs previous run · 12 Aug 2026" + weighted-scoring line ("58.80 earned weight ÷ 75.00 available weight. 1 check was skipped and excluded from both the numerator and the denominator.").
- Trend `Chart` panel ("Aligned authentication, fabrikam.example", 72px, ember-toned since the trend is down 95%→81.9%) with legend footer.
- 4-tile grid, each a card-grid mini-header (SPF / DKIM / DMARC / MTA-STS): MTA-STS uses a dashed-border "Skipped" treatment (neutral pill + "Skipped, not a pass." — no policy file found at the well-known path).
- Flush Panel "Assessment history" table (Started/Outcome/Score/Change), 4 rows 29 Jul → 19 Aug showing the score dropping 89.70→78.40.
- H2 "DKIM selector health" + dashed canvas disclaimer box ("Best-effort, incomplete selector catalogue... absence is not evidence it doesn't exist") + flush Panel selector table (Selector/First-last seen/Pass rate/DNS and key/Rotation): `default` (99.1%, "1024-bit RSA (weak)", "Stale rotation"), `vendor2024` (0.0%, "DNS record missing: mail using this selector fails DKIM", "Not assessed").
- **States**: no assessment run yet → `EmptyState` prompting to run one. Loading → Skeleton over score/chart/tables.
- **Interactions**: the authenticated surface can start a manual assessment, with at most one queued or running assessment per tenant/domain. It observes terminal state through at most 60 sequential collection reads five seconds apart, then leaves any still-running work in history rather than polling without bound. Run history is directly paginated, and selecting a run loads its detail route.

### 5. Sources.dc.html
**Purpose**: sending-source inventory grouped by network/ASN, plus a source drilldown (enrichment, heuristic classification, auth history).
- Eyebrow "Sending infrastructure" + H1 "Sources by network" + subtitle.
- A bulk-action bar (accent-tinted, shown mid-selection: "1 source selected" + "Approve selected"/"Mark third-party") sits above the network groups — real `SourceInventoryPage` supports multi-select + `POST /api/v1/sources/decisions`. 4 network groups (2rem gap column), each row now starts with a selection checkbox, then icon tile + mono IP + PTR hostname + "N messages · last seen DATE" + status pill: Aligned=success or Needs review=ember. The 2 "needs review" groups get `--color-accent-subtle` Panel background.
- Divider, then "Source drilldown": eyebrow + mono H2 (`198.51.100.9`) + description + 4 **enabled** actions (Approve source / Mute 30d / Add tag or note / Mark third-party) + a "Decision: Unreviewed" caption — the mutation API (`PATCH /api/v1/sources/{ip}`, `source_decision` table with `unreviewed`/`approved`/`third-party`/`unauthorized` + `mutedUntil`) is real and wired now; this is no longer a read-only mock. Note: the real `onForwardingDecision` verdict options aren't in what was read for this pass — flagging rather than guessing at its exact labels.
- Panel column (2rem gap): "Enrichment" (Network/PTR/Forward-confirmed DNS/Observed-range 4-field grid), "Likely unauthorised traffic" heuristic card (eyebrow "Heuristic, not certainty" + confidence + explanatory bullets + forwarded-vs-unauthorised message counts + 2 more disabled buttons — classification-confirmation is a separate, still-unwired action from the decision buttons above), "Operator context" (empty: "No operator tags or notes have been recorded"), "DKIM selectors seen from this source", flush "Authentication history" table (Period/Messages/Aligned DKIM/Aligned SPF/Override reason — 3 weekly rows, all failing; real page paginates this via cursor — add a "Load more" control).
- **States**: no sources → `EmptyState`. Drilldown with nothing selected → needs a "select a source above" prompt state (the mock always shows one IP because that's the one under review) — design this before implementation.
- **Interactions**: clicking a source's mono IP scrolls to and swaps the drilldown (only wired for one IP via anchor in the mock). Approve/mute/tag/mark-third-party now call the real decision API; a decision suppresses future new-sender alerts for that source only.

### 6. TLS.dc.html
**Purpose**: TLS-RPT-derived delivery health for one domain's inbound MX (acme.example in the mock).
- Eyebrow "TLS reporting" + H1 "Reported TLS delivery" + subtitle caveating explicitly that this is sender-submitted, not a synthetic probe.
- 3 `StatCard`s: Successful sessions (48,206), Failed sessions (312), Reporting senders (6).
- Flush Panel "Submitted sessions over time" (Reporting period/Policy MX target/Successful/Failed/Success rate — 4 rows, 2 MX hosts × 2 periods).
- Flush Panel "Failure explanations" (2 rows: `certificate-expired` mono chip + ember count + explanation; `starttls-not-supported` + warn count + explanation).
- Panel "Failing MX hosts" (ordered list: mx2 · 302 failed, mx1 · 10 failed).
- Panel "Certificate health by MX host" (new — grounded in `src/analytics/certificate-health.ts`, a dedicated module distinct from the raw failure-explanation rows above): one row per MX host with its latest state (`Expired`/`Not trusted`/`Not expired at last probe`/`Inconclusive`) and provenance tag (`Observed` from TLS reports, or `Probed` if the optional external SMTP prober is configured).
- Flush Panel "Reporting-sender coverage" table (sender/reports/observed period/successful/failed for google.com, outlook.com, yahoo.com, amazonses.com) with an info-icon footer disclaimer: a name appearing here means a submission claimed that reporting sender, it does not verify identity; absence means unknown coverage, not zero delivery.
- Panel "Limitations" (new — the 4 caveats `certificate-health.ts` states explicitly): passive reports only unless a probe is configured; best-effort reporting means silence ≠ health; a probe is point-in-time and doesn't prove trust across every sender's trust store; some TLS reports omit the MX hostname, so those alerts can't be assigned per-host history.
- **States**: no TLS-RPT data yet → `EmptyState` explaining coverage is voluntary (absence ≠ failure, matching the domain's established voice). Loading → Skeleton stat cards + tables.
- **Interactions**: entirely read-only. A period/MX filter is a reasonable future addition if data outgrows one table.

### 7. Rollout.dc.html
**Purpose**: model the effect of moving each domain to stricter DMARC enforcement before doing it.
- Eyebrow "Guided policy rollout" + H1 "Rollout & enforcement" + subtitle stating the conservative-by-design philosophy directly (cost of a wrong yes = lost legitimate mail; cost of a wrong no = delayed rollout).
- One Panel per domain (1.25rem gap column): acme.example ("Likely safe to advance"/success); fabrikam.example ("Not yet · 2 blockers"/ember + "Review" button anchoring to its readiness section below); contoso.example and northwind.example both dimmed to 0.7 opacity with a neutral "Unavailable" pill and "Awaiting verification"/"Fix DNS first" trailing captions (readiness can't be assessed before DNS verifies).
- Divider, then fabrikam's full readiness assessment: eyebrow + H2 "fabrikam.example: moving to p=quarantine", an ember-bordered warning banner ("Not recommended yet..."), "Observation window" label+body pair (30-day minimum window rationale), Panel "If quarantine had been enforced over this window" (2 sources listed with would-have-been-quarantined message counts + reasons, plus "all other sources: 0 messages affected"), H3 "Blockers" + 2 Panels (unauthorized-SPF/DKIM vendor source; no-reverse-DNS new source), each with a resolution suggestion.
- **States**: a domain without a full 30-day window → the Observation window copy should say so explicitly rather than showing partial numbers (matches its own "may not have appeared yet" caveat). Loading → Skeleton over the what-if panel and blockers.
- **Interactions**: "Review" scrolls to the readiness section (in-page anchor in the mock; make it a real navigation/expand if domains scale past a handful). No action is modeled for actually changing the policy — that belongs in Domains.dc.html or its own confirm flow, once blockers clear.

### 8. Alerts.dc.html
**Purpose**: configure alert rules and delivery channels; review alert history. **This surface is fully implemented server-side** (`src/client/alerts.jsx` + the `/api/v1/alerts/*` routes) — build against the real API contract below, not a future one.
- H1 "Alerts & notifications" + subtitle + primary "New rule", now `disabled` with a caption "Custom rule creation is not available yet." (matches the real page: the rule catalogue is fixed, seeded server-side; there is no rule-builder). `Tabs`: Rules / Delivery channels / Alert history.
- **Rules**: 5 Panels (1.25rem gap) — one per real `ruleType`, each now also exposing the actual per-rule tunables the API accepts (`RuleEditor` in `alerts.jsx`: severity, delivery mode, scope, channel selection, threshold, a raw JSON parameters field, and a "Save rule" action that `PATCH`es `/api/v1/alerts/rules/{id}`): "New sender detected" (floor of 5 messages/day, not 25 — that was a guessed number, this is the real seeded default), "Compliance regression" (1-day comparison vs a 14-day baseline, 10-point drop), "DNS drift & policy downgrade" (ember "High severity" tag), "Failure spike & TLS delivery" (off — `Toggle` false, dimmed — until 7 days of baseline data exist, not 14), and a 5th card new to this pass: "Ingest pipeline health" (tenant-wide only — its Scope field is fixed/disabled, since `ingest-health.ts` throws if given a per-domain scope; ties to Diagnostics).
- **Delivery channels**: the page lists destinations and lets operators add, test or remove them. The operator-only `PATCH /api/v1/alerts/channels/:channelId` can pause or resume a delivery channel or change its approved destination without losing rule assignments or delivery history. It refuses to pause the last enabled delivery channel of an enabled no-report rule. A destination change clears the latest outcome. For webhooks, it also clears any old custom headers unless the request supplies replacements. The API never returns custom header values or a full webhook or chat destination.
- **Alert history**: flush Panel table (Severity pill/Alert/Domain/Detail/Fired) — severity pill vocabulary fixed to `Critical`/`Warn`/`Info` (never "High"; the API's `AlertSeverity` type has exactly those three values), 6 rows. A new "Digests" section below it lists per-channel daily digest deliveries (channel, UTC period, event count, delivery-state pill) — the real digest is one-per-channel per UTC day, not a single weekly rollup.
- **States**: empty history → `EmptyState` ("Nothing has fired yet").
- **Interactions**: `Toggle` flips a rule's enabled state; "Save rule" persists the full tunable set. Channel `Test` sends a synthetic dispatch (`eventType: 'channel-test'`). For email, the subject and message identify the test and say that no action is needed. `Remove` detaches the channel from any rule referencing it (the API returns which rule IDs were detached; consider surfacing that in a confirm step).

### 9. Diagnostics.dc.html
**Purpose**: ingest-pipeline operational health, platform-wide — explicitly not domain compliance (see its subtitle). New "Platform" nav group.
- H1 "Diagnostics" + subtitle. 5 `StatCard`s: Reports received 30d (293), Parsed (98.6%), Deduped (11), Failed (2, trend down "Down from 6 last week"), Unknown format (1).
- H2 "Pipeline alerts" + flush Panel, 2 rows: absence alert on northwind.example (warn, "Established interval: every 2–3 days · last report 10 Aug 2026"), unknown-format-rate spike (ember, "Baseline is under 0.5% · triggered 19 Aug, 03:14").
- H2 "Failures by category" + explanatory line + 3-tile grid: Malformed input (1, "expected at volume, never pages"), Internal failure (1, "always pages"), External dependency (1, "retried automatically") — mirrors the repo's own error taxonomy almost verbatim.
- H2 "Pipeline throughput" + `Tabs` (By reporter / By domain) + a flush Panel table per tab (entity / Received / Parsed / Deduped / Failed / Unknown). By-domain's contoso.example row is all zero with an info-icon footer note that this is expected pending verification, not a failure.
- **⚠ Build note — read before implementing**: this whole screen is speculative ahead of the real backend. `MSS-0041` ("Ingest pipeline observability and failure alerting") is still **To Do/parked** — none of its 5 acceptance criteria are implemented. The Analytics Engine rollup that *does* exist (`src/storage/analytics.ts`) tracks per-**message** authentication outcomes — blobs `[reportType, policyDomain, sourceIp, disposition, dkimEvaluated, spfEvaluated, reporterOrg, providerKey]`, double `[messageCount]`, always weighted by `_sample_interval` — which is downstream of ingest entirely and does **not** carry received/parsed/deduped/failed/unknown pipeline-stage counts. Implementing this screen for real needs new instrumentation in `src/ingest/decode/*.ts` and `src/workers/ingest.ts` (structured logs per the repo's malformed-input/internal-failure/external-dependency-failure taxonomy, exported via the existing OTLP→Grafana/Tempo pipeline, or a new dedicated Analytics Engine dataset) — not a read against the existing message rollup.
- **States**: nothing firing → the Pipeline alerts Panel should collapse to one reassuring line rather than stay empty (match the app's "Nothing is running right now" style). Loading → Skeleton stat row + tables.
- **Interactions**: tab switch is wired. No mutating actions — monitoring-only, consistent with MSS-0041's own framing.

---

## Notification emails (7 — all under 600px, table-based, MSO-safe)
Shared shell: canvas bg `#f9f6f2`; white 600px card, `1px solid #e0ded9`, `12px` radius. Header: 28px violet logo tile ("T", bg `#ece2ff`, text `#7b50b9`) + "TrustHeader" wordmark. Category pill keyed to severity — info/digest: bg `#e2f0ea` / text `#00764d`; warn: bg `#f8eace` / text `#905e00`; high/ember: bg `#fbe2df` / text `#c21725`. H1 headline, intro paragraph, a type-specific evidence block (3-col mono stat row and/or a bordered detail list), a reassurance line stating plainly what did **not** happen, a solid `#00764d` CTA button, footer with a one-line subscription reason + "Manage alert settings" link.

1. **Compliance Regression Alert.html** — fabrikam.example, 96.1%→81.9% aligned pass rate, 2 sources responsible.
2. **New Sender Alert.html** — acme.example; 203.0.113.44, 340 msgs/24h vs 0 prior history.
3. **Policy Downgrade Alert.html** — northwind.example; DMARC `p=reject`→`p=none`, before/after record diff block.
4. **Failure Spike Alert.html** — contoso.example; SPF failures 3.4x the 14-day baseline.
5. **TLS Delivery Alert.html** — acme.example; certificate-expired on mx1, reported by 2 senders.
6. **Daily Digest Email.html** — all 4 domains; a different shape from the incident emails (a recurring roundup, not a single event) — per-domain one-line status list + a 3-item "open findings" list. Renamed from "Weekly Digest": the real cadence is one digest per channel per UTC day (`renderDailyDigestEmail`), not weekly.
7. **Generic Alert Email.html**: Historical mock-up of the fallback layout. It does not show current channel-test copy. See [`src/alerting/email-templates.ts`](../../../src/alerting/email-templates.ts) for the copy the renderer uses.

All 7 map 1:1 to the Rules tab, the channel Test action, and Alert-history rows in `Alerts.dc.html`. Unlike at the last handoff, the alert engine (MSS-0115–0121, mostly Done) **is implemented server-side** — these are the literal templates in `src/alerting/email-templates.ts`, not a future target; treat their copy and structure as close to final, only the sample data is illustrative.

---

## Design tokens

**Color** (OKLCH, hex noted where an email template already needed a fallback):
- Canvas `oklch(0.975 0.006 85)` (~`#f9f6f2`) · Surface `oklch(1 0 0)` (`#fff`) · Border `oklch(0.9 0.007 85)` (~`#e0ded9`)
- Ink `oklch(0.2 0.02 260)` (~`#11161f`) · Ink-light `oklch(0.35 0.02 260)` (~`#343b45`) · Ink-faint `oklch(0.48 0.015 260)` · Muted `oklch(0.55 0.015 260)` (~`#6c727b`)
- Accent (brand, jade) `oklch(0.49 0.13 165)` = `#00764d` · Accent-light `oklch(0.93 0.035 165)` (~`#e2f0ea`)
- Accent-product (violet, "this is TrustHeader not the platform brand") `oklch(0.53 0.16 300)` = `#7b50b9` · light `oklch(0.93 0.04 300)` (~`#ece2ff`)
- Success `oklch(0.49 0.15 155)` · Warn `oklch(0.52 0.15 85)` (text ~`#905e00`, light bg ~`#f8eace`) · Ember `oklch(0.52 0.2 25)` (text ~`#c21725`, light bg ~`#fbe2df`)
- Sidebar `oklch(0.18 0.025 260)` → top `oklch(0.22 0.03 260)`, active pill `oklch(0.36 0.06 165)`
- Full dark-mode repoints exist for every token above (`.dark{...}` in `tokens/colors.css`) — surfaces lift rather than invert.

**Type**: Geist (UI), JetBrains Mono (IDs/values/scores). H1 24px/700, section header ~17px/600, body 14px/13px, caption 12px, eyebrow 12px/600/uppercase. Stat values 30px semibold tabular-nums (screens here use a slightly larger 36px mono for the Assessments score specifically).

**Spacing**: 4px base scale. Card padding 20–28px. 32px between major sections, 24px between panels, 16px inside grids, 12px in list rows, 8px between buttons.

**Radius**: 8px controls, 12px cards, `999px`/full pills and toggles.

---

## Data contracts
Ground truth from the repo, for whoever wires these screens to real data:
- **Message-level rollup (implemented)** — `src/storage/analytics.ts`: Analytics Engine dataset, one index (`sha256-v1:<hash>` or a short legacy `tenantId:policyDomain`), blobs `[reportType, policyDomain, sourceIp, disposition, dkimEvaluated, spfEvaluated, reporterOrg, providerKey]`, double `[messageCount]`. **Always weight by `_sample_interval`** (`weightedCount`/`weightedMessageSum` helpers exist for this — a bare `COUNT(*)` undercounts silently). 3-month retention only; not the system of record. Backs Reports, Assessments, Sources, TLS delivery directly.
- **Domain health** — `doc-0004` §9.1 `DomainHealth`/`DomainSummary`: status `verified`/`action-needed`/`could-not-check`/`stale` (reuses `VerificationStatus`, no parallel enum), `staleAfterHours` frozen at **36**, staleness is orthogonal to status, `health: null` means never checked. Derived **only** from `DomainDnsSnapshotStore.latest` — the list route must never resolve DNS live. Backs Domains.dc.html's status pills and Overview's "Domains needing attention".
- **Ingest-pipeline-stage metrics** (received/parsed/deduped/failed/unknown, used on Diagnostics) — **not instrumented yet** (MSS-0041 is parked/To Do). Do not retrofit onto `analytics.ts`; it measures something else. Build fresh per the note under screen 9 above.
- **Alert rules/history** — MSS-0115 through MSS-0121, **implemented server-side** (mostly Done; MSS-0121 webhook delivery and parts of MSS-0120's email delivery remain To Do/Parked pending a real sender/allowlist). Alerts.dc.html's 5 rule cards, channel list and history/digests table, and the 7 email templates, mirror the real `AlertRuleConfigV1`, channel, attempt and digest shapes in `src/alerting/*` and `src/api/alerts.ts` directly — this is no longer speculative design.

## Assets
- **m7kni design system bundle** (`_ds/` folder, copied alongside): `tokens/{colors,typography,spacing,radius,elevation,motion,fonts,base}.css`, `_ds_bundle.js` (component bundle), `styles.css`. Load order matters — see any screen's `<head>` for the exact sequence.
- **Icons**: Lucide, outline/2px stroke/24px viewbox, via the DS `Icon` component. Used in this set: `layout-dashboard, network, file-text, stethoscope, server, shield-alert, plane, triangle-alert, activity, shield-check, chevron-right, search, funnel, download, circle-check-big, clock, info, copy, circle-x, circle-alert, file-code, wifi, layers, chart-column, git-compare, external-link, log-out`. All already vendored — no new icon assets needed. (`log-out` stands in for a missing mail/envelope glyph on the Alerts delivery-channels row — swap when the DS adds one.)
- **Fonts**: Geist (UI) + JetBrains Mono, self-hosted via `tokens/fonts.css`.

## Files
```
Overview.dc.html
Domains.dc.html
Reports.dc.html
Assessments.dc.html
Sources.dc.html
TLS.dc.html
Rollout.dc.html
Alerts.dc.html
Diagnostics.dc.html
Compliance Regression Alert.html
New Sender Alert.html
Policy Downgrade Alert.html
Failure Spike Alert.html
TLS Delivery Alert.html
Daily Digest Email.html
Generic Alert Email.html
support.js               — DC runtime; only needed to preview the .dc.html files directly in a browser
_ds/                     — design system bundle (tokens, components, fonts) referenced by every screen
```

## Re-landing an updated export

The design tool's canvas is the source, and this directory is a copy of an export from it. **Two
things must be redone every time a new bundle lands**, because neither survives a re-export:

- **Sample data reintroduces a real monitored domain.** The canvas holds it, so each export brings it
  back. Replace it with `example.com` before committing. This repository is bound for public release
  and the rule against real monitored domains in `docs/` applies here like anywhere else.
  Fixing it in the canvas is the only permanent fix; until then, sweep after every export.
- **Mailbox providers named as observed sending sources stay.** Naming a third party to attribute
  observed mail is data, not comparison, and a source table that anonymises its senders cannot tell
  an operator which platform sends their mail. Do not sanitise those.

`biome.json` excludes this directory (`!!docs/design/trustheader` under `files.includes`). That is
deliberate: reformatting an export would make every future bundle produce a spurious diff against
a file nobody here authored.
