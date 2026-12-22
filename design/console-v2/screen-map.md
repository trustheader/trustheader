# Screen map - every surface in `src/client/` to an archetype

Repo: `trustheader/trustheader` at `4f1c8c664eed`. Every `.jsx` surface under `src/client/` appears
below, including the ones not drawn, so nothing falls out of scope by omission. Non-surface files
(`main.jsx`, `routes.js`, `chart.jsx`, `chart-palette.js`, `presentation.jsx`,
`theme-preference.js`, `domain-sections.js`, `product-surfaces.jsx`, `surface-shared.jsx`,
`shell-primitives.jsx`, `styles.css`, `foundation.css`, `design-system.jsx`) are listed at the end
with their disposition.

Three entries were added after the original derivation, at the commit that closed the mapped-route
migration: `search.jsx`, which the first pass omitted, and `shell-primitives.jsx` and
`chart-palette.js`, which the migration itself introduced. They take existing anatomies and
dispositions; no archetype was added.

`report-charts.jsx` is the extracted chart consumer within the existing Report Explorer. It
implements the outcome and source charts already specified in section 8 of the implementation
specification; it adds no route or archetype.

The seven archetypes:

| Archetype | Drawn in | Anatomy |
| --- | --- | --- |
| **Shell** | `Console Shell.dc.html` | sidebar, top bar, content region, bulk bar |
| **Dashboard** | `Overview.dc.html` | stat strip, chart, two-column panels, activity list |
| **List** | `Domain List.dc.html` | stat strip, filter row, dense table, selection, bulk bar |
| **Detail** | `Domain Detail.dc.html` | identity header, fact strip, tabs, attention aside |
| **Explorer** | `Report Explorer.dc.html` | list plus charts plus a drill-in with a raw view |
| **Findings** | `Assessment Posture.dc.html` | graded rows: outcome, evidence, recommended fix |
| **Timeline** | `Incident View.dc.html` | rolled-up status, fact strip, event rail, artifact aside |
| **Editor** | `Record Editor.dc.html` | fields with validation, diff, unsaved bar, confirm dialog |
| **Entry** | `Sign In.dc.html` | single card, provider handoff |
| **States** | `Console Shell.dc.html` | skeleton, refresh, empty, error, denied, toasts |

Every surface below uses one of these. Where a surface needs a variant, the variant is named and
described; it is never a new anatomy.

---

## Monitoring

| Surface | Route | Archetype | Notes |
| --- | --- | --- | --- |
| `overview.jsx` | `/` | Dashboard | Drawn. Stat strip absorbs `StatCard`. The three inclusion-origin panels (authentically included, operator included, unassessed) become a fourth stat-strip row above the trend, not three cards. `FirstRunOverview` becomes the written empty state plus the journey rail from screen 04, no `Stepper`. |
| `domain-management.jsx` | `/domains`, `/domains/new`, `/domains/:domain` | List + Detail + Editor | Drawn. The largest file in the client and it currently does all three jobs. Split it: `/domains` is the List, `/domains/:domain` is the Detail, `/domains/new` and the ingest-mode change flow are the Editor. The `.domain-list` `<ul>` becomes a real table. The `domain-change-preview` becomes the Editor's diff viewer; the `change-acknowledgement` checkbox becomes the confirm-destructive dialog. |
| `domain-journey.jsx` | `/domains/:domain/journey` | Detail tab | The journey rail on screen 04 is this surface, promoted. Confirm the real stage list. |
| `domain-spf-activity.jsx` | `/domains/:domain/spf-activity` | Detail tab, List in miniature | Filter row plus dense table. Include an inline meter on the lookup-count column. |
| `domain-dkim-keys.jsx` | `/domains/:domain/dkim-keys` | Detail tab, List in miniature | Drawn as the DKIM keys table on screen 04. Selector mono, one status word per selector, key strength as a note not a second pill. |
| `domain-subdomains.jsx` | `/domains/:domain/subdomains` | Detail tab, List in miniature | Columns keep their labels: Subdomain, Observed through, First observed, Last observed, Policy coverage, Next step. "Next step" is a link, not a button per row. |
| `domain-reporters.jsx` | `/domains/:domain/reporters` | Detail tab, List in miniature | Same table as the Overview reporter-coverage panel, scoped to one domain. Receipt state is the status word; cadence is mono. |
| `domain-dependencies.jsx` | `/domains/:domain/dependencies` | Detail tab, Findings | Each discovered dependency is a finding row: what it is, what was observed, what to do. |
| `domain-lockdown.jsx` | `/domains/:domain/lockdown` | Editor, instructions-only variant | Generated non-sending posture values, consequences and rollback guidance, with a verification action. The shipping page never publishes DNS and has no apply control. |
| `domain-tls-policy.jsx` | `/domains/:domain/tls-policy` | Explorer | Four failure-category stats, the testing-to-enforce panel as a Findings row, then the served-policies and reported-periods tables. Ambiguous attribution stays ambiguous; never guess a version from timing. |
| `domain-bimi.jsx` | `/domains/:domain/bimi` | Editor | Drawn in summary on screen 04. Full surface is the Editor with the record diff and the VMC field. |
| `domain-managed-records.jsx` | `/domains/:domain/managed-records` | Editor | Previous verified against current observed is exactly the diff viewer. Replace the `window.confirm` with the confirm-destructive dialog; restore is a published DNS change. |
| `domain-hosted-spf.jsx` | `/domains/:domain/hosted-spf` | Editor | Drawn in summary on screen 04. The 10-lookup budget is a meter with warn and fail bands. |
| `domain-probe.jsx` | `/domains/:domain/probe` | Findings | Probe results are findings. A probe that could not run is `○ SKIPPED`, never a pass. |
| `delegation-exit.jsx` | `/domains/:domain/exit` | Detail | Exit bundle. Fact strip plus the records table (Purpose, Name, Type, Value) plus the event table (Time, Kind, Action, Summary). Every value copyable. |
| `report-surface.jsx` + `reports.jsx` + `report-charts.jsx` | `/reports` | Explorer | Drawn. `reports.jsx` is 58KB and currently holds the browser, import, triage, failure reports, receipt evidence and the authenticity override. Split along the tabs: Ingested reports, Alignment and volume, Needs triage. The chart consumer belongs to Alignment and volume and retains the accessible data tables. The three-status-pill row becomes one status word plus a note. Failure-report purge is confirm-destructive with typed confirmation. |
| `assessment-surface.jsx` | `/assessments` | Findings | Drawn. The four posture tiles (SPF, DKIM, DMARC, MTA-STS) become the fact strip plus segmented filters, not tiles. `AssessmentRunControls` becomes the top bar's one primary button plus an `aria-live` region, not a panel. Selector health is a Detail tab table. |
| `sources.jsx` + `source-surface.jsx` | `/sources`, `/sources/:source` | List + Detail | Not drawn. Source inventory is the List (identifier mono, ASN and rDNS inline in faint, volume with a meter, one status word). A single source is the Detail, with the forwarded-mail explanation as a Findings row. |
| `tls-surface.jsx` | `/tls` | Explorer | Not drawn. Same shape as `domain-tls-policy.jsx` at tenant scope. |
| `incidents.jsx` | `/incidents` | List + Timeline | Drawn. The queue is the List (Source, Status, Volume, Last observed), the row opens the Timeline. Drop the per-row "Review incident" button; row click opens detail. |
| `registration.jsx` | `/registration` | List | Not drawn. Registration changes per monitored domain, one status word per row. |
| `inbound.jsx` | `/inbound` | Dashboard | Not drawn. Inbound posture summary. Behind the `inboundOnly` nav flag, which stays. |
| `inbound-setup.jsx` | `/inbound/setup` | Editor | Not drawn. Channel configuration. |
| `inbound-correspondent.jsx` | `/inbound/correspondents/:domain` | Detail | Not drawn. One correspondent domain. |
| `inbound-signals.jsx` | `/inbound/signals` | List | Not drawn. Signal rows with verdict quality as the note beside the status. |
| `inbound-coverage.jsx` | (panel) | Dashboard panel | Not drawn. Coverage panel inside `/inbound`, not its own route. |

## Policy

| Surface | Route | Archetype | Notes |
| --- | --- | --- | --- |
| `rollout.jsx` | `/rollout` | Findings | Not drawn. The staged plan is read-only Findings rows (current stage, evidence, next action with its record). The shipping page has no stage-apply control. Record guidance is displayed as code, not an application action. |
| `compliance.jsx` | `/compliance` | Explorer | Not drawn. Evidence point picker is the filter row (one labelled datetime input plus one primary action). The control-mapping table is the main table; per-mapping domain findings are Findings rows. "Not assessable" applicability stays literal. Download is one action, not two buttons. |
| `compliance-trend.jsx` | (panel) | Dashboard panel | Drawn as the Overview trend chart. Keep the daily results table beneath the chart as the accessible equivalent; it is already correct. |

## Automation

| Surface | Route | Archetype | Notes |
| --- | --- | --- | --- |
| `alerts.jsx` | `/alerts` | List + Editor | Not drawn. 33KB, three tabs. Rules is a List (rule, severity, scope, channels, enabled) where the row opens an Editor, not eleven stacked forms. Delivery channels is a List plus an add form. Alert history and digests are Lists. The webhook delivery log is a Detail tab. Severity is the status word: critical maps to `● FAIL`, warn to `◆ WARN`, info to `▫ INFO`. |
| `scheduled-exports.jsx` | `/scheduled-exports` | List + Editor | Not drawn. 31KB. Schedules are a List; pause, resume and delete are bulk-bar actions, not per-row buttons. Delete is confirm-destructive. |
| `bulk-export.jsx` | `/data-export` | Editor | Not drawn. Export request form plus a result list. |
| `relay.jsx` | `/relay` | List + Editor | Not drawn. |

## Tools

| Surface | Route | Archetype | Notes |
| --- | --- | --- | --- |
| `search.jsx` | `/search` | List, grouped-results variant | Not drawn. Reached from the top bar's search trigger, which is drawn on screen 01. The query form is the filter row: one labelled input and one primary action, no stat strip. The five result kinds (Monitored domains, Source addresses, DKIM selectors, Reporters, Report IDs) are five dense table sections under their own headings, in that fixed order, each capped at eight rows. Every row is a link to a destination that already exists; search never renders a detail view of its own. Identifiers mono, the trailing detail string faint, no status word. A group with no matches keeps its heading and says so. Zero results overall is the written empty state naming the five kinds that were searched. The truncation flag is a refine-the-search note beneath the last group, in an `aria-live` region. No selection and no bulk bar: results are read-only. |
| `spam-check.jsx` | `/spam-check` | Findings | Not drawn. Check results are findings with evidence and a fix. |
| `diagnostics.jsx` | `/diagnostics` | Explorer | Not drawn. 20KB. The event table (Event, Severity, Delivery, Detail, Recorded) is the main table; the pipeline counters (Received, Parsed, Deduped, Failed, Unknown) are the stat strip. Dead letters get their own segmented filter, not a separate panel. |

## Administration

| Surface | Route | Archetype | Notes |
| --- | --- | --- | --- |
| `roles.jsx` | `/roles` | List + Editor | Not drawn. Identity, Role, Updated. The per-row action column goes; role change opens the Editor. |
| `audit.jsx` | `/audit` | List | Not drawn. Time, Actor, Action, Target, Outcome. Outcome is the status word. Actor and target mono. No selection, no bulk bar: an audit log is read-only. |
| `usage.jsx` | `/usage` | Dashboard | Not drawn. Store, Count, Bytes, Retained-object trend. The trend column is a sparkline using `--color-chart-2`; bytes right-aligned with `tabular-nums`. |
| `retention.jsx` | `/retention` | List, read-only policy view | Not drawn. Store, Effective window, Eligible objects, Measured bytes. Displays the effective retention policy and eligibility; there is no window editor or policy-write control. |
| `pending-changes.jsx` | `/pending-changes` | List + Editor | Not drawn. Each pending record change is a row; approving it opens the diff viewer. |

## Not a surface

| File | Disposition |
| --- | --- |
| `app-shell.jsx` | Rewritten on the `app-shell` registry block. Keep `resolveAppRoute`, `resolvePolicyDomainScope`, `selectedPolicyDomain`, `readRememberedPolicyDomain`, `writeRememberedPolicyDomain`, `domainSurfaceHref`, `loadInstanceStatus`, `hasDemoModeHint`, `drawerFocusTarget` and `RouteErrorBoundary` unchanged. Replace only the markup and the `navigation` array's grouping and icons. |
| `design-system.jsx` | Deleted. Export-by-export replacement table in `implementation-spec.md` section 6. |
| `styles.css`, `foundation.css` | Deleted. Every value is a token or a bridged utility. |
| `chart.jsx` | Kept. Update `echartsTheme` to the v2 token names and the new chart palette. The `aria.enabled` description and the `ResizeObserver` are already right. |
| `chart-palette.js` | Kept. Holds the per-theme chart series derived in `implementation-spec.md`. `chart.jsx` is its only reader; no surface imports it directly. |
| `presentation.jsx` | Kept. `Timestamp` and `formatOperatorTimestamp` are the single source of time formatting: relative in lists, absolute in detail views. Make sure every screen uses it rather than formatting inline. |
| `theme-preference.js` | Kept unchanged. It already owns `data-theme` on the root, which is what `@custom-variant dark` binds to. |
| `domain-sections.js` | Kept. The twelve section labels are the Detail page's tab list verbatim. |
| `product-surfaces.jsx` | Kept as the re-export barrel. |
| `shell-primitives.jsx` | Kept. The shared `Button`, `ErrorState`, `RouteLoadingState` and `Avatar` that the shell and every migrated surface use. Not a destination, so it carries no archetype; its rendered states come from the States archetype and `docs/patterns/states.md`. |
| `surface-shared.jsx` | Kept, reworked. `useSurface` stays. `SurfaceState`, `SurfaceError`, `EmptyState` usage moves to the written states from `docs/patterns/states.md`. `DomainPicker`'s list of buttons becomes the top bar's domain scope select, as drawn on screen 05. |
| `not-found.jsx` | States. One sentence and one link back. |
| `main.jsx` | Update the font imports and the stylesheet imports. |
| `routes.js` | Unchanged. No route is added or removed by this design, except the optional `/reports/:id` noted as assumption 11. |
