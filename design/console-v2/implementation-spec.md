# TrustHeader console - m7kni Design System v2 implementation spec

Source of the design: the ten archetype screens in this export, each drawn light and dark, plus
two narrow shell variants. Source of the information architecture: `src/client/` in
`trustheader/trustheader` at `4f1c8c664eed`. Source of the visual law: `m7kni/design-system`
(`FOUNDATIONS.md`, `DESIGN.md`, `docs/patterns/`, `docs/voice.md`).

**Standing copy rule for everything in this console, including code comments and commit
messages: no em dash and no en dash anywhere. A spaced hyphen is the only dash.**

---

## 1. Route

The console is React, so v2 adoption and the Tailwind v4 migration are one piece of work, not a
restyle followed by a migration.

1. Add `@m7kni/tokens` and `@m7kni/ui`. Tailwind v4 with `packages/ui/src/theme.css` as the theme
   entry; that file is what maps `bg-canvas`, `text-ink`, `text-ok` and the shadcn vocabulary onto
   the token variables. Do not restate token values anywhere in this repo.
2. Delete `src/client/foundation.css` and `src/client/styles.css`. Every value they carried is now
   a token or a Tailwind utility bridged to one.
3. Delete `src/client/design-system.jsx`. Section 6 maps each of its exports onto a registry item.
4. Replace `lucide-react` with `@phosphor-icons/react` (regular weight only). Mapping in section 5.
5. Replace the `@fontsource-variable/geist` import with self-hosted Hanken Grotesk. Section 4.
6. Regroup the sidebar per section 10. No route changes, no destination renames.
7. Roll the archetypes across every surface using `screen-map.md`.

Theme handling stays as it is in `theme-preference.js`: the app owns `data-theme` on the root and
may set it from the system preference. Tailwind's `dark:` variant is bound to that attribute by
`@custom-variant dark` in `theme.css`, never to the OS directly.

---

## 2. Tokens by surface, text role and state

Everything below is a token name from `@m7kni/tokens`. No hex literals in application code.

### Surfaces

| Surface | Token | Where |
| --- | --- | --- |
| Page background | `--color-bg-canvas` | app shell root, the region behind the content column |
| Chrome and panels | `--color-bg-surface` | sidebar, top bar, stat strip, filter row, tables |
| Raised | `--color-bg-raised` | dialogs, dropdown menus, toasts, active segmented control thumb |
| Row hover | `--color-bg-hover` | table row hover, nav item hover, segmented control track |
| Row selected | `--color-bg-selected` | selected table rows, active nav item background |
| Meter track | ink-derived, see below | inline meters, tick lines, in-cell furniture |
| Inverse | `--color-bg-inverse` | bulk action bar, unsaved changes bar |
| Accent fill | `--color-bg-accent` | the one primary button per view region, active nav left edge, focus ring |
| Accent tint | `--color-bg-accent-soft` | avatar chip, selected radio card, accent-tinted callouts |

In-cell furniture is derived from ink, never from a fixed grey, so it survives hover and selected
row backgrounds:

```css
color-mix(in oklab, var(--color-fg-default) 14%, var(--color-bg-surface))
```

This is the rule that stops a meter track from disappearing on a hovered row. It appears in the
domain list `Unaligned` column, the report browser `Unaligned` column, and the hosted SPF lookup
meter on the domain detail.

### Derived alphas

The token set has no backdrop, shadow or on-inverse-alpha token, so four things that need a
translucent colour derive one the same way the meter track does. **Never a hex or a raw `oklch()`
literal for these.** See assumption 13: these four recipes are the shape of a token family the
system is missing.

| Use | Recipe |
| --- | --- |
| Overlay backdrop (dialog, drawer) | `color-mix(in oklab, var(--color-bg-inverse) 20%, transparent)` plus `backdrop-filter: blur(2px)`. Matches `dialog.tsx`'s `bg-black/10 supports-backdrop-filter:backdrop-blur-xs`, sourced from ink rather than black |
| Overlay separation | `0 0 0 1px color-mix(in oklab, var(--color-fg-default) 10%, transparent)` plus a soft drop from `var(--color-bg-inverse)` at 12%. This is `dialog.tsx`'s `ring-1 ring-foreground/10`; the ring does the work, the drop is secondary |
| Segmented control active thumb | `0 1px 2px color-mix(in oklab, var(--color-fg-default) 8%, transparent)` on `--color-bg-canvas`. This is `tabs.tsx`'s `data-active:bg-background data-active:shadow-sm` |
| Hairlines and fills on an inverse bar | `color-mix(in oklab, var(--color-fg-on-inverse) N%, transparent)`, N = 22 for borders and dividers, 10 to 14 for button fills |

The board chrome around each frame in the screen files (the desk background, the frame border, the
caption greys) is presentation scaffolding for this document and is deliberately outside the token
system. Nothing inside a frame is.

### Text roles

| Role | Token | Size and weight | Example |
| --- | --- | --- | --- |
| Page title | `--color-fg-default` | 15px / 600 | "Domains" in the top bar |
| Detail identity | `--color-fg-default` | mono 15px / 600 | `northbeamgroup.com` in the detail header |
| Section heading | `--color-fg-default` | 13.5px / 600 | "DNS records", "Compliance trend" |
| Body | `--color-fg-default` | 13.5px / 400 | finding descriptions, dialog bodies |
| Secondary body | `--color-fg-soft` | 12.5px / 400 | finding detail, radio card detail |
| Table cell | `--color-fg-default` | 12.5px / 400 | human columns |
| Machine value | `--color-fg-default` | mono 12.5px / 500, `tabular-nums` | domains, IPs, counts, selectors |
| Column header | `--color-fg-muted` | 11px / 500 | `Policy domain`, `Aligned pass` |
| Micro-label | `--color-fg-muted` | mono 10px / 500, `--tracking-label`, uppercase | `MONITORED DOMAINS`, `OBSERVED` |
| Meta and note | `--color-fg-muted` | 11px or mono 11px / 400 | status notes, freshness, breadcrumb context |
| Stat figure | `--color-fg-default` | 24px / 600, `tabular-nums` | the four stat strip figures |
| Placeholder and disabled | `--color-fg-faint` | inherits | search placeholder, version string, empty diff gutter |
| On accent | `--color-fg-on-accent` | inherits | primary button label |
| On inverse | `--color-fg-on-inverse` | inherits | bulk bar, unsaved changes bar |

`--color-fg-faint` is decorative, placeholder and disabled only. It is exempt from the AA text gate
and must never carry readable copy.

### Status and semantic

| Meaning | Token | Shape | Word |
| --- | --- | --- | --- |
| Pass, published, aligned, delivered | `--color-status-ok` | `■` | `OK` or `PASS` |
| Warn, needs review, testing mode, stale | `--color-status-warn` | `◆` | `WARN` |
| Fail, missing record, spoof incident, error | `--color-status-fail` | `●` | `FAIL`, `ERROR` |
| Skipped, could not run | `--color-fg-muted` | `○` | `SKIPPED` |
| Informational | `--color-fg-muted` | `▫` | `INFO` |

The repo's finding contract has six distinct outcomes (`pass`, `fail`, `warn`, `info`, `skipped`,
`error`). The system defines three shapes. The mapping above adds two neutral shapes rather than
collapsing `skipped` into either a pass or a failure, because the repo's scoring rules depend on
that distinction. `error` shares the fail colour and shape but keeps its own word.

Semantic colour never travels alone. Every use in these screens is colour plus a shape plus a word,
and a plain-language note whenever the state is not OK.

### Borders and rules

| Use | Token |
| --- | --- |
| Hairline between rows, cells, sections | `--color-border-default` |
| Input and control outline, presence dot when offline | `--color-border-strong` |

Structure is rules and hairlines, not cards. One container level fewer than feels natural. Nothing
in these screens is a rounded card with its own drop shadow; the stat strip is divided cells.

---

## 3. Spacing, radius, density

Spacing is only ever a step on the 4px scale: `--space-1` 4, `--space-2` 8, `--space-3` 12,
`--space-4` 16, `--space-5` 20, `--space-6` 24, `--space-8` 32, `--space-12` 48, `--space-16` 64.
Never an intermediate value.

| Region | Padding | Token |
| --- | --- | --- |
| Sidebar brand row | 12 / 16 | `--space-3` / `--space-4` |
| Sidebar nav item | 6 / 16 | half `--space-3` / `--space-4` |
| Sidebar group label | 0 16 4 | `--space-4`, `--space-1` |
| Top bar | 12 / 24 | `--space-3` / `--space-6` |
| Stat strip cell | 12 / 24 | `--space-3` / `--space-6` |
| Filter row | 8 / 24 | `--space-2` / `--space-6` |
| Table cell | 0 / 8, first and last 24 | `--space-2`, `--space-6` |
| Detail fact strip cell | 10 / 20 | `--space-5` |
| Finding row | 14 / 24 | `--space-6` |
| Aside column | 10 / 16 | `--space-4` |
| Dialog | 16 | `--space-4` |
| Toast | 10 / 12 | `--space-3` |

The 6px nav item padding is the one half-step. It exists because `--row-table` is 36px and nav
items must read denser than table rows; treat it as `py-1.5` in Tailwind, which is what the
system's own `AppShell` block uses.

Radius: `--radius-control` 3px on every control, `--radius-container` 0 on every container,
`--radius-overlay` 6px on dialogs, menus and toasts, `--radius-full` on dots and avatars only.
No rounded cards, no pill buttons.

Row height is `--row-table` (36px) everywhere, including the phone stacked rows, which use two
lines inside a taller row rather than a shorter one.

Fixed geometry: sidebar 200px, icon rail 48px, phone drawer 264px, detail aside 280px, incident
aside 320px, editor aside 300px. The content region is the only thing that scrolls; table headers
stick with `position: sticky; top: 0` and `--color-bg-surface`.

---

## 4. Fonts

Replace the current `@fontsource-variable/geist` import in `src/client/main.jsx`.

| Role | Family | Package | Weights |
| --- | --- | --- | --- |
| UI text | Hanken Grotesk | `@fontsource-variable/hanken-grotesk` | 400, 500, 600, 700 |
| Machine text | JetBrains Mono | `@fontsource-variable/jetbrains-mono` (already present) | 400, 500, 600 |

Self-host both. The design system ships the exact subsets it uses at
`packages/tokens/fonts/`: `hanken-grotesk-latin.woff2`, `hanken-grotesk-latin-ext.woff2`,
`jetbrains-mono-latin.woff2`, `jetbrains-mono-latin-ext.woff2`, with the `@font-face` block in
`styles/fonts.css`. Copying those four files and that stylesheet is preferred over the fontsource
packages, because it guarantees the same subsets and metrics as the system's own renders.

Resolve families through `--font-family-sans` and `--font-family-mono` only, or the Tailwind
`font-sans` / `font-mono` utilities that `theme.css` points at them. No other families, no other
weights.

Machine text is mono, always: policy domains, hostnames, IP addresses, DNS record names and values,
DKIM selectors, policy ids, report ids, SHA-256 digests, timestamps, byte sizes, counts, scores,
percentages, tenant names, version strings, and every uppercase micro-label. Human prose is sans.
`tabular-nums` on every column of digits that aligns.

---

## 5. Icons

Phosphor, regular weight, one set, 15px in the sidebar and top bar, 14px inside buttons, 16px in
alerts and toasts. Import from `@phosphor-icons/react`. Never emoji, never a second set.

### lucide to Phosphor, every icon currently imported

Complete for the 31 icons imported across `src/client/` and `src/features/`.

| lucide | Phosphor | Used in |
| --- | --- | --- |
| `Activity` | `PulseIcon` | Diagnostics nav, audit rows, alert rule icons, activity rows |
| `AlertTriangle` | `WarningIcon` | `ErrorState` in `design-system.jsx` |
| `Bell` | `BellIcon` | Alerts and notifications nav |
| `CalendarClock` | `CalendarDotIcon` | Scheduled exports nav, Retention nav |
| `ChartColumn` | `ChartBarIcon` | compliance-posture-regression alert rule |
| `ChevronRight` | `CaretRightIcon` | breadcrumb separator |
| `CircleHelp` | `QuestionIcon` | `EmptyState` in `design-system.jsx` |
| `Clock3` | `ClockIcon` | stale and unchecked attention rows |
| `Download` | `DownloadSimpleIcon` | Data export nav, report download, evidence pack, exit bundle |
| `FileText` | `FileTextIcon` | Reports nav |
| `GitCompare` | `GitDiffIcon` | dns-drift and registration-change alert rules |
| `LayoutDashboard` | `SquaresFourIcon` | Overview nav |
| `LoaderCircle` | `CircleNotchIcon` | `InlineLoader`, action spinners |
| `Menu` | `ListIcon` | phone drawer trigger |
| `Moon` | `MoonIcon` | theme control, dark |
| `Network` | `TreeStructureIcon` | Domains nav, add-domain form |
| `Pause` | `PauseIcon` | scheduled export paused |
| `Plane` | `PaperPlaneTiltIcon` | Rollout and enforcement nav |
| `Play` | `PlayIcon` | scheduled export resume |
| `Plus` | `PlusIcon` | Add domain, Add host, Add channel, Add header |
| `RefreshCw` | `ArrowClockwiseIcon` | refresh and retry actions |
| `Search` | `MagnifyingGlassIcon` | global search, filter fields, new-sender alert rule |
| `Server` | see note | Sources, Relay, Storage and usage nav |
| `ShieldAlert` | see note | TLS delivery, Spoof incidents, Inbound analysis nav |
| `ShieldCheck` | see note | brand mark, Spam check, Access and roles nav, assessment activity |
| `Stethoscope` | `StethoscopeIcon` | Assessments nav, Run assessment |
| `Sun` | `SunIcon` | theme control, light |
| `Trash2` | `TrashIcon` | destructive actions |
| `TriangleAlert` | `WarningIcon` | could-not-check attention rows, failure-spike alert rule |
| `Upload` | `UploadSimpleIcon` | Import reports |
| `X` | `XIcon` | close drawer, dismiss toast, remove row |

Note on the three overloaded icons. The current shell uses `Server` for three different
destinations, `ShieldAlert` for three, and `ShieldCheck` for three more. One icon meaning three
things breaks the system's "one set, one meaning" rule, so each destination gets a distinct
Phosphor icon:

| Destination | Phosphor | Replaces |
| --- | --- | --- |
| Sources | `HardDrivesIcon` | `Server` |
| Relay | `ArrowsLeftRightIcon` | `Server` |
| Storage and usage | `DatabaseIcon` | `Server` |
| TLS delivery | `LockKeyIcon` | `ShieldAlert` |
| Spoof incidents | `SirenIcon` | `ShieldAlert` |
| Inbound analysis | `TrayArrowDownIcon` | `ShieldAlert` |
| Spam check | `ShieldCheckIcon` | `ShieldCheck`, kept |
| Access and roles | `UsersThreeIcon` | `ShieldCheck` |
| Registrations | `IdentificationCardIcon` | `Network` |
| Compliance evidence | `SealCheckIcon` | `FileText` |
| Pending changes | `GitPullRequestIcon` | `FileText` |
| Audit log | `ListMagnifyingGlassIcon` | `Activity` |
| Diagnostics | `PulseIcon` | `Activity` |

### Icon per nav item, final set

`SquaresFourIcon` Overview / `TreeStructureIcon` Domains / `FileTextIcon` Reports /
`StethoscopeIcon` Assessments / `HardDrivesIcon` Sources / `LockKeyIcon` TLS delivery /
`SirenIcon` Spoof incidents / `IdentificationCardIcon` Registrations / `TrayArrowDownIcon` Inbound
analysis / `PaperPlaneTiltIcon` Rollout & enforcement / `SealCheckIcon` Compliance evidence /
`BellIcon` Alerts & notifications / `CalendarDotIcon` Scheduled exports / `DownloadSimpleIcon`
Data export / `ArrowsLeftRightIcon` Relay / `ShieldCheckIcon` Spam check / `PulseIcon` Diagnostics /
`UsersThreeIcon` Access and roles / `ListMagnifyingGlassIcon` Audit log / `DatabaseIcon` Storage and
usage / `ClockCounterClockwiseIcon` Retention / `GitPullRequestIcon` Pending changes.

### Icon per action

| Action | Phosphor |
| --- | --- |
| Add domain, Add host, Add channel | `PlusIcon` |
| Run assessment | `StethoscopeIcon` |
| Import reports | `UploadSimpleIcon` |
| Export CSV, Download payload, Evidence pack | `DownloadSimpleIcon` |
| Publish policy | no icon, label only |
| Remove hosted policy, Delete report | `TrashIcon` |
| Purge reports | `WarningOctagonIcon` |
| Apply lockdown | `LockKeyIcon` |
| Mark mitigated, Save | `CheckIcon` |
| Try again, Retry | `ArrowClockwiseIcon` |
| Copy value | `CopyIcon` |
| Columns picker | `ColumnsIcon` |
| Save view | `BookmarkSimpleIcon` |
| Sign in | `SignInIcon` |
| Sign out | `SignOutIcon` |
| Overflow menu | `DotsThreeIcon` |
| Back | `ArrowLeftIcon` |
| Group collapse | `CaretDownIcon` |
| Select dropdown | `CaretDownIcon` |
| Inline spinner | `CircleNotchIcon` |
| Inline error | `WarningCircleIcon` |
| Inline warning | `WarningIcon` |
| Inline info and notes | `InfoIcon` |
| Toast success | `CheckCircleIcon` |
| Toast failure | `XCircleIcon` |

### Product mark

The brand row uses the TrustHeader mark from the design system's product mark family: an envelope
with the flap drawn as a single V, badged with a ring and a centre dot. Grid 72x72, `currentColor`,
`fill: none`, stroke 4 at 20px (the small cut, used at or below 24px), butt caps, miter joins,
`rx="3"` corners. Source geometry is `PM_BODY.trustheader` and `PM_BADGE.trustheader` in the design
system's `cards/marks.js`. Coloured `--color-bg-accent` on light, `--color-fg-soft` or accent on
dark. No padlock: the subject is a signed message, not a locked one.

---

## 6. Registry items and blocks per screen

`npx shadcn add` from `packages/ui/public/r/<name>.json`. Copy the component, do not rebuild it.

### Retired `design-system.jsx` exports

| Old export | Replacement |
| --- | --- |
| `Panel` | nothing. Sections are hairline-separated regions, not panels |
| `Button` | `button` |
| `StatCard` | `list-page` block, `StatStrip` |
| `StatusPill` | `status-word` |
| `Tabs`, `TabPanel`, `nextTabIndex` | `tabs` |
| `TextField`, `Select`, `Toggle` | `input` + `label`, `select`, `switch` |
| `EmptyState`, `ErrorState` | bespoke per `docs/patterns/states.md`, written not decorated |
| `Skeleton`, `LoadingState`, `RouteLoadingState` | `skeleton` |
| `InlineLoader` | `CircleNotchIcon` |
| `Explanation` | bespoke `<details>`, or move the text into the region it explains |
| `Stepper` | bespoke journey rail, see screen 04 |
| `Avatar` | bespoke 20px initials chip on `--color-bg-accent-soft` |
| `Kbd` | bespoke `<kbd>`, 1px `--color-border-default`, `--radius-control` |
| `Icon` | nothing. Import the Phosphor icon directly |

### Per screen

| Screen | Registry items and blocks | Bespoke |
| --- | --- | --- |
| 01 App shell | `app-shell` (`AppShell`, `BulkActionBar`), `input`, `separator`, `dropdown-menu`, `tooltip` | collapsible nav groups, saved views list, theme segmented control, account menu trigger, TrustHeader mark, icon rail, phone drawer |
| 02 Overview | `app-shell`, `list-page` (`StatStrip`), `status-word`, `tabs` | ECharts trend and reporter charts, attention list rows, activity rows |
| 03 Domain list | `list-page` (`StatStrip`, `ListPage`), `table`, `checkbox`, `input`, `tabs`, `status-word`, `meter`, `app-shell` (`BulkActionBar`), `button` | Save view button, presence dot, written empty state |
| 04 Domain detail | `tabs`, `table`, `status-word`, `meter`, `dropdown-menu`, `separator`, `button` | fact strip cells, journey rail, DNS record rows, code block, attention aside |
| 05 Report explorer | `list-page` (`StatStrip`), `table`, `tabs`, `input`, `select`, `popover` (date range), `status-word`, `meter`, `button` | ECharts alignment and source charts, raw payload viewer with gutter, verdict cells |
| 06 Assessment | `list-page` (`StatStrip`), `tabs`, `table`, `status-word`, `select`, `button` | finding rows (three column grid), observed and expected code blocks, skipped note |
| 07 Incident | `table`, `select`, `textarea`, `label`, `button`, `status-word` | timeline rail with state transition chips, artifact panel |
| 08 Editor | `radio-group`, `input`, `label`, `button`, `dialog`, `separator`, `status-word` | diff viewer with sign gutter, validation aside, unsaved changes bar (`BulkActionBar` styling, different content) |
| 09 Sign in | `button`, `alert` | entry card, demo mode banner |
| 10 States | `skeleton`, `sonner` (toasts), `button`, `alert` | written empty, error and permission-denied regions |

The unsaved changes bar reuses `BulkActionBar`'s geometry and inverse background but carries a
change count and a consequence sentence instead of a selection count. Extend `BulkActionBar` with
an optional `count` that is not a selection, rather than writing a second component.

---

## 7. Interaction states

| State | Treatment |
| --- | --- |
| Focus visible | 1px `--color-bg-accent` border plus a 3px ring at `color-mix(in oklab, var(--color-bg-accent) 26%, transparent)`. Never an outline offset that clips inside a table cell |
| Nav item hover | `--color-bg-hover`, no motion, no scale |
| Nav item active | 2px left edge in `--color-bg-accent`, `--color-bg-selected` background, `--color-fg-default` at weight 500 |
| Table row hover | `--color-bg-hover`. In-cell meter tracks stay visible because they derive from ink |
| Table row selected | `--color-bg-selected` plus `inset 2px 0 0 var(--color-bg-accent)` |
| Segmented control active | `--color-bg-raised` thumb with a 1px shadow, on a `--color-bg-hover` track |
| Tab active | 2px bottom edge in `--color-fg-default`, label at `--color-fg-default`. Inactive labels `--color-fg-muted` |
| Button primary hover | `--color-accent-hover` |
| Button outline hover | `--color-bg-hover` |
| Button destructive | text `--color-status-fail` on `color-mix(in oklab, var(--color-status-fail) 12%, transparent)`. Never a solid red fill |
| Button active | `translate-y-px`. No bounce, no scale |
| Disabled | `opacity: 0.5`, `pointer-events: none`, `cursor: not-allowed`. Never a new colour |
| Field invalid | 1px `--color-status-fail` border plus a 3px `--color-status-fail` ring at 20 percent, and a message naming the fix beneath |
| Motion | `--duration-fast` 120ms to `--duration-slow` 200ms, ease out. `prefers-reduced-motion` collapses all of it, including the skeleton pulse and the ECharts `animationDuration` |

### Control sizes

The screens are drawn one step denser than the registry defaults, which is a deliberate deviation
recorded as assumption 14. Use these props so the picture and the component agree:

| Control | Registry default | Use | How |
| --- | --- | --- | --- |
| `Button` | `h-8` 32px | 28px | `size="sm"`, which is already `h-7` |
| `Button` icon only | `size-8` | 28px | `size="icon-sm"` |
| `Input` | `h-8` | 28px | `className="h-7"` |
| `SelectTrigger` | `h-8` | 28px | `size="sm"` |
| `TabsList` | `h-8` | 28px | `className="h-7"` |
| `Checkbox` | `size-4` 16px, `rounded-[4px]` | unchanged | no override. 4px is the system's one deliberate exception to the 3px control radius, and the indicator is a Phosphor `CheckIcon` at `size-3.5`, never a text glyph |
| `RadioGroupItem` | `size-4` 16px | unchanged | no override. Checked is `data-checked:border-primary data-checked:bg-primary`: the accent fills the circle and the 8px pip is `primary-foreground`, so it reads the same way as a checked checkbox |
| `Skeleton` | `animate-pulse rounded-md bg-muted` | unchanged | `bg-muted` resolves to `--color-bg-hover`, deliberately near-flat against the surface. Do not substitute `--color-bg-track`, which is reserved for meters |
| `Dialog` | `p-4 gap-4`, `DialogTitle` `text-base font-medium`, `DialogFooter` tinted band flush to the edges | unchanged | the confirm-destructive dialogs on screen 08b use the real footer band; do not float the buttons on the body background |
| `Textarea` | `min-h-16` | unchanged | the incident note field |
| `Toaster` | `--normal-bg` `--color-bg-raised`, `--border-radius` `--radius-overlay`, Phosphor `CheckCircleIcon` and `XCircleIcon` at `size-4` | unchanged | `sonner.tsx` already observes `data-theme` on the root, so it needs no theme wiring |

---

## 8. Chart treatment

Charts stay ECharts with the SVG renderer, as in `src/client/chart.jsx`. Replace `echartsTheme`'s
`--color-chart-1` through `--color-chart-6` reads with the palette below. Everything else in the
theme function already reads tokens and only needs the token names updated.

### Two palettes, one rule

A chart series either encodes an **authentication outcome** or an **identity**.

- **Outcome series use the semantic ramp**, not the categorical palette: `--color-status-ok` for
  aligned, `--color-status-warn` for partially aligned, `--color-bg-accent` for the second partial
  band, `--color-status-fail` for unaligned. This is why the alignment chart on screen 05 does not
  use the derived palette. The legend always carries the word, so colour is never alone.
- **Identity series use the categorical palette**: reporters, sending sources, policy versions,
  channels, stores. Hue there is arbitrary, which is exactly what a rotation is for.

Single-series charts (the compliance trend) use `--color-bg-accent` with an 8 percent area fill.

### Categorical palette derivation

The accent is `#1d6a8a`, which is `oklch(0.494 0.088 231)`. The palette rotates hue around it and
walks lightness so the series survive greyscale.

```
series n (1..6):  H = 201 + 30(n-1)
                  C = 0.075                       (accent chroma, eased back so series
                                                   never out-shout the accent)
                  L = 0.360 + 0.056(n-1)          light theme
                  L = 0.580 + 0.052(n-1)          dark theme
```

The 30 degree ladder spans 201 to 351, centred on the accent's 231. That window is chosen to clear
the semantic hues: `--color-status-ok` is at 154, `--color-status-warn` at 78,
`--color-status-fail` at 29. The nearest approach is series 6 at 351, which is 38 degrees from
fail, and series 1 at 201, which is 47 degrees from ok. No categorical series can be mistaken for
a status colour.

Lightness is a monotone ladder rather than a constant, because six series at one lightness are
indistinguishable in greyscale. Ordering the ladder with the hue rotation means the greyscale
reading is the same as the legend order.

**Light theme**

| Series | OKLCH | Hex | vs `bg-surface` | vs `bg-canvas` |
| --- | --- | --- | --- | --- |
| 1 | `oklch(0.360 0.075 201)` | `#00484d` | 9.83:1 | 9.24:1 |
| 2 | `oklch(0.416 0.075 231)` | `#14536d` | 8.03:1 | 7.55:1 |
| 3 | `oklch(0.472 0.075 261)` | `#435b86` | 6.49:1 | 6.10:1 |
| 4 | `oklch(0.528 0.075 291)` | `#6b6394` | 5.21:1 | 4.90:1 |
| 5 | `oklch(0.584 0.075 321)` | `#906d97` | 4.15:1 | 3.90:1 |
| 6 | `oklch(0.640 0.075 351)` | `#b07992` | 3.33:1 | 3.13:1 |

**Dark theme**

| Series | OKLCH | Hex | vs `bg-surface` | vs `bg-canvas` |
| --- | --- | --- | --- | --- |
| 1 | `oklch(0.580 0.075 201)` | `#3b888d` | 4.14:1 | 4.43:1 |
| 2 | `oklch(0.632 0.075 231)` | `#5892af` | 4.99:1 | 5.34:1 |
| 3 | `oklch(0.684 0.075 261)` | `#7f9ac8` | 5.98:1 | 6.40:1 |
| 4 | `oklch(0.736 0.075 291)` | `#a9a2d6` | 7.17:1 | 7.68:1 |
| 5 | `oklch(0.788 0.075 321)` | `#d0abd8` | 8.53:1 | 9.13:1 |
| 6 | `oklch(0.840 0.075 351)` | `#f2b7d0` | 10.12:1 | 10.83:1 |

Every series clears 3:1 against both backgrounds in both themes, which is the AA threshold for
graphical objects. The lowest is light series 6 at 3.33:1. Adjacent luminance steps are at least
1.21x apart, so the ladder reads in greyscale.

These twelve values belong in `packages/tokens` as `--color-chart-1` through `--color-chart-6`
with a dark re-pointing, generated by the same Style Dictionary build as everything else, so the
console keeps consuming token names and never a hex. Until they land there, the console reads them
from a single local constant, not scattered literals.

### Chart furniture

| Element | Token |
| --- | --- |
| Axis line, split line | `--color-border-default` |
| Axis label | `--color-fg-muted`, mono 10px |
| Tooltip background | `--color-bg-surface`, border `--color-border-default`, `--radius-overlay` |
| Tooltip text | `--color-fg-default`, mono 11px |
| Background | transparent, always. The chart inherits the surface it sits on |
| Line width | 2px. Symbol size 4 |
| Bar width | 10px horizontal, 18px vertical stacks |

Greyscale and colour-blind safety for identity series does not rest on the lightness ladder alone.
Give each series a symbol shape (`circle`, `rect`, `diamond`, `triangle`, `pin`, `arrow` in series
order) whenever more than three identity series appear in one chart, and label the largest two
series directly. `aria.enabled` stays true with a written `description`, as it already is in
`chart.jsx`.

Gaps are gaps. `connectNulls: false` and a dashed "no reports received" legend entry, never a line
interpolated across days with no evidence.

---

## 9. Dark theme deltas that are not mechanical

Most of dark is the tokens re-pointing themselves. These are the places that needed a decision.

1. **The dark accent takes dark ink.** `--color-bg-accent` is `#66aecb` on dark and
   `--color-fg-on-accent` becomes `#0e161b`. A light accent fill with white text fails AA. This
   affects every primary button, the avatar chip, and the active nav left edge.
2. **Surfaces lift, they do not invert.** canvas 0.195, surface 0.225, raised 0.26. The sidebar
   stays lighter than the canvas in both themes. The v1 dark rail is gone.
3. **The inverse bars lose their contrast trick, and the hairline has to be derived.** On light,
   `--color-bg-inverse` (0.27) against a 0.982 surface is 14.28:1 and reads as a distinct plane
   with no help. On dark the bar is 0.245 and the table above it is 0.225, which is **1.05:1**: the
   bulk action bar and the unsaved-changes bar dissolve into the table unless they are given a
   boundary. Both are the bars that tell an operator a destructive or pending change is staged, so
   this is not cosmetic.

   `--color-border-strong` does not fix it. On dark it is 0.4, which is only 1.77:1 against the
   bar. Use the derived-alpha family from section 2 instead:

   ```css
   border-top: 1px solid color-mix(in oklab, var(--color-fg-on-inverse) 30%, transparent);
   ```

   That measures in both themes and needs no per-theme override, because it mixes off the ink that
   already sits on the bar. Applied to `BulkActionBar` and to the unsaved-changes bar.

   The destructive button inside the bars keeps `--color-status-fail`, which is `#d97b64` on dark
   and clears AA on that background.
4. **The chart palette is a different ladder, not the light one lightened.** Light walks 0.360 up
   to 0.640 because it must stay dark enough to contrast with a near-white surface. Dark walks
   0.580 to 0.840. The hues are identical, so a reader switching themes sees the same series
   identity; the lightness order is preserved, so the greyscale reading is unchanged.
5. **Status fills soften.** `color-mix` tints for destructive buttons and diff rows use the same 9
   to 14 percent recipe, but on dark the mix lands against a 0.225 surface, so the result is
   subtler. Do not raise the percentage to compensate. The shape and word carry the meaning.
6. **The overlay backdrop is one recipe, not one value.** It is
   `color-mix(in oklab, var(--color-bg-inverse) 20%, transparent)` in both themes, so it resolves
   against a 0.27 ink on light and a 0.245 ink on dark. On dark that reads as a slight dimming
   rather than a scrim, which is correct: the dialog lifts by tint and ring, not by darkening
   everything else. Do not raise the percentage on dark to make it look like the light scrim.
7. **Overlays separate by ring, not by shadow.** `dialog.tsx` uses `ring-1 ring-foreground/10`
   with only a small drop. On light the drop reads; on dark it does almost nothing and the ring is
   the whole separation. Keep the ring in both themes, and do not compensate on dark by deepening
   the drop.
8. **Meter tracks are recomputed, not reused.** The `color-mix` against `--color-bg-surface`
   resolves differently per theme, which is the point of deriving from ink. A hardcoded track from
   light mode disappears on dark.

---

## 10. Sidebar regrouping

Destinations, routes and labels are unchanged. Grouping is reorganised from seven groups to five,
because `docs/patterns/app-shell.md` caps top-level destinations and says to group rather than
scroll. Groups are collapsible; Monitoring is open by default.

| Destination | Route | Old group | New group |
| --- | --- | --- | --- |
| Overview | `/` | Monitoring | Monitoring |
| Domains | `/domains` | Monitoring | Monitoring |
| Reports | `/reports` | Monitoring | Monitoring |
| Assessments | `/assessments` | Monitoring | Monitoring |
| Sources | `/sources` | Monitoring | Monitoring |
| TLS delivery | `/tls` | Monitoring | Monitoring |
| Spoof incidents | `/incidents` | Monitoring | Monitoring |
| Registrations | `/registration` | Monitoring | Monitoring |
| Inbound analysis | `/inbound` | Monitoring | Monitoring |
| Rollout & enforcement | `/rollout` | Policy | Policy |
| Compliance evidence | `/compliance` | Reporting | Policy |
| Alerts & notifications | `/alerts` | Automation | Automation |
| Scheduled exports | `/scheduled-exports` | Automation | Automation |
| Data export | `/data-export` | Automation | Automation |
| Relay | `/relay` | Automation | Automation |
| Spam check | `/spam-check` | Tools | Tools |
| Diagnostics | `/diagnostics` | Platform | Tools |
| Access and roles | `/roles` | Administration | Administration |
| Audit log | `/audit` | Administration | Administration |
| Storage and usage | `/usage` | Administration | Administration |
| Retention | `/retention` | Administration | Administration |
| Pending changes | `/pending-changes` | Administration | Administration |

Two groups were absorbed: Reporting (one item) into Policy, because compliance evidence is a policy
artifact; Platform (one item) into Tools, because diagnostics is an operator tool. Nothing moved
out of Monitoring, Automation or Administration.

Counts appear beside a nav item only where the number is actionable: Domains (monitored),
Assessments (findings needing action), Sources (observed in 30 days), Spoof incidents (open),
Pending changes (awaiting approval). No count on a destination where the number would be
decorative.

Saved views sit below the nav as sidebar links, per the pattern. Saving the current view is one
small action in the filter row, never a form panel.

Narrow variants:

- **Below 1200px** the sidebar collapses to a 48px icon rail. Group labels and counts drop, labels
  move to tooltips, the active item keeps its accent left edge as an inset shadow. Saved views move
  behind the rail's last icon.
- **Below 768px** the rail becomes an overlay drawer opened from the top bar. The full grouped nav
  returns inside the drawer at 264px with 8px item padding, because a touch target needs the room.
  The account row and sign out move into the drawer footer. The table becomes a stacked row list:
  identifier and policy on the first line, magnitude and status on the second, still one status per
  row.

---

## 11. Account and tenant context

The top bar's right side, in order: last poll (mono meta), global search with a `/` hint, theme
segmented control, account menu, then the one primary action.

The account menu is identity plus provenance plus sign out. It shows `r.knight`, the tenant as
read-only context, "Signed in via Access", and Sign out. There is no tenant switcher: the schema is
tenant-scoped but the app resolves one tenant per authenticated session, so a switcher would imply
a capability that does not exist. If multi-tenant sessions land later, the switcher belongs here,
not in the sidebar brand row.

---

## 12. Accessibility per archetype

Every fg/bg pair in these screens clears AA in both themes: 4.5:1 for text, 3:1 for large text and
graphical objects. That is enforced by `tools/contrast_check.py` in the design system, not by eye.
The per-archetype notes below are the things the contrast script cannot check.

**App shell.** Skip link to `#main-content` stays, first in tab order, visible on focus. The
sidebar keeps `aria-label="Application navigation"` and the nav `aria-label="Primary navigation"`.
Collapsible group labels are `<button aria-expanded>` controlling the list, not a styled div. The
active item keeps `aria-current="page"`. The drawer keeps the existing focus trap and Escape
handler from `app-shell.jsx` and returns focus to its trigger; `drawerFocusTarget` is already
correct and should be kept. The icon rail's tooltips are `aria-label` on the link, not
title-attribute only. `inert` on the content column while the drawer is open, as now.

**List page.** The table is a real `<table>` with `<th scope="col">`. The select-all checkbox is
labelled "Select all rows" and each row checkbox names its row. The presence dot is
`aria-hidden`; live and offline are also in the status column, so the dot is never the only
carrier. Meters are `aria-hidden` decoration beside a real number, so a screen reader hears
"9,412" not a bar. The bulk bar is `role="region"` with an `aria-live="polite"` count so selection
changes are announced. Sort state on the sorted column header via `aria-sort`.

**Detail page.** The identifier is in the document title and the breadcrumb. Tabs are the `tabs`
registry item, so roving tabindex and arrow-key movement come from Base UI; do not hand-roll it.
Copy-on-click values need a visible focusable affordance and an `aria-live` confirmation, not a
silent clipboard write. The attention aside is `<aside aria-label="Needs attention">` and comes
after the main content in DOM order.

**Report explorer.** The date range is two labelled date inputs, not a calendar-only widget. The
raw payload viewer is a `<pre>` with `tabindex="0"` and an `aria-label` naming the report, and its
line-number gutter is `aria-hidden` so line numbers are not read into the payload. Parse-warning
callouts are `role="alert"` only when they appear after an action; on first load they are static
notes.

**Assessment.** Each finding is an `<article>` with the outcome word in the accessible name, so a
screen reader hears "FAIL, DKIM selector legacy07 has no DNS record" without relying on colour.
Observed and expected are `<code>` inside a definition-list relationship, not adjacent divs.
The skipped note is `role="note"`. Severity and outcome are separate words, never merged into one
coloured chip.

**Incident.** The timeline is an `<ol>`; each `<li>` leads with its absolute timestamp. State
transitions carry the words "open to investigating", not an arrow glyph alone. The operator update
form has real labels, and the status `<select>` is a labelled select. Downloading an artifact
announces via `aria-live` that nothing was sent.

**Form and editor.** Every field has a `<label>`, not a placeholder as label. Invalid fields get
`aria-invalid` plus `aria-describedby` pointing at the message that names the fix. The unsaved
changes bar is `role="region" aria-live="polite"`. The destructive dialog is `role="alertdialog"`
with `aria-describedby` on the say-what-is-safe paragraph, focus on Cancel when it opens, Escape
cancels, and focus returns to the trigger.

**Sign in.** One `<h1>`. The redirect target is visible text, not only a link title. The demo-mode
banner is `role="status"` and persistent, matching `DemoModeBanner` today.

**System states.** Skeletons are `role="status"` with an `aria-label` and appear only after 200ms.
Refresh never blanks a table that had data. Errors are inline in the region that failed, in plain
language, never raw API text, and never a toast when the operator has to act. Toasts are
`role="status"`, 4 seconds, dismissible, never stacked more than two.

---

## 13. Assumptions

Where the repo and the brief left a gap, this is what was decided and why.

1. **Chart palette derivation.** The brief points at the precedent recorded in the m7kni.io hub's
   `extra.css`. That repo was not connected, so the ladder in section 8 was derived from first
   principles against the v2 tokens and its contrast measured directly. Reconcile the constants
   with `extra.css` before landing; if the hub uses a different step or window, the hub wins and
   only the numbers change, not the two-palette rule.
2. **Chart tokens do not exist yet.** `--color-chart-1` through `6` are v1 names read by
   `chart.jsx`. Section 8 assumes they are re-added to `packages/tokens` with the new values and a
   dark re-pointing. Until then the console holds them in one constant.
3. **Six finding outcomes, three shapes.** The system defines `■ ◆ ●`. The repo's contract has six
   outcomes. Two neutral shapes (`○` skipped, `▫` info) were added rather than folding `skipped`
   into pass or fail, because the repo's scoring explicitly excludes skipped checks from both sides
   of the ratio. This is an addition to the system and should be proposed back to it.
4. **A failure toast exists.** `docs/patterns/states.md` says toasts are for confirmations of
   actions that succeeded away from the current view, and never for errors. The brief asks for a
   failure toast. Screen 10 shows one, scoped to an action that failed away from the current view
   (a scheduled export that did not run), carrying a link into the view that can fix it. Errors the
   operator must act on stay inline. If the system disagrees, drop the failure toast and surface
   those through the alert history instead.
5. **Sidebar regrouping.** Confirmed as in scope: grouping is organisation, not information
   architecture. Section 10 carries the full mapping. No destination was renamed.
6. **Distinct icons for overloaded destinations.** Nine destinations shared three lucide icons.
   Section 5 assigns each a distinct Phosphor icon. This changes what an operator sees, but not
   what anything is called.
7. **Tenant is read-only context.** No tenant switcher, per section 11.
8. **Mock data is fictional.** Every domain, source, address, selector, policy id and digest in
   these screens is invented and does not resolve. The repo's demo seed uses reserved `.invalid`
   addresses; these screens use plausible operator-looking values instead, so density and truncation
   are realistic. Do not copy them into any fixture.
9. **Assessment score presentation.** The repo shows a rounded score and its weight derivation
   separately. The fact strip shows both, with derivation as a mono fraction, because an operator
   who does not trust the number needs the ratio next to it.
10. **Journey stage count.** `domain-journey.jsx` was not read in full. The six-stage rail on screen
    04 is inferred from the repo's onboarding steps and the rollout stages. Confirm the real stage
    list before building.
11. **Report drill-in route.** The current console opens receipt evidence inline in the reports
    table rather than at its own route. Screen 05b treats a single report as a detail page. That
    implies a route (`/reports/:id`) that does not exist today. If adding it is out of scope, the
    same layout works as a full-width inline expansion, but the inline three-status-pill row in
    `reports.jsx` still has to go: one status word per row.
13. **Four token families are missing.** The system has no backdrop, overlay-shadow,
    control-shadow or on-inverse-alpha token, so the four recipes in section 2 derive them from
    ink, the same way the meter track does. They should become tokens
    (`--color-overlay-backdrop`, `--shadow-overlay`, `--shadow-control`, and an on-inverse alpha
    scale) in `packages/tokens`, generated by the same build, so consumers stop hand-mixing. Until
    they exist, every screen file here uses the recipe verbatim and no literal.
14. **Controls are one step denser than the registry defaults.** The registry ships 32px controls
    and the DS `ListPage` block uses them. These screens use 28px throughout, which is the
    existing `size="sm"` variant for Button and SelectTrigger and a one-class override for Input
    and TabsList. Section 7 lists the exact props. The reason is the brief's "keep the density"
    and the fact that a 200px sidebar with 22 destinations sets a denser baseline than the
    reference mock. If a review prefers the registry default, the change is those five props and
    nothing else: no spacing, type or layout value depends on 28px.
15. **Checkbox radius is 4px, not 3px.** `checkbox.tsx` uses `rounded-[4px]` where every other
    control uses `--radius-control`. This looks like a deliberate optical correction on a small
    square, so it is reproduced as-is rather than normalised. Worth confirming it is intentional.
16. **`Explanation` blocks.** The current console has several collapsed `<details>` guidance blocks.
    They are kept as `<details>` where the text is genuinely optional, and inlined where it is a
    caveat the operator needs to read (the "aggregate reports do not include headers" line, the
    "silence is not health" line). Which of the existing ones move is a copy decision, not a design
    one, and needs a pass against `docs/voice.md`.
