import { StatusWord, Tabs, TabsContent, TabsList, TabsTrigger } from "@m7kni/ui";
import { InfoIcon } from "@phosphor-icons/react";

import ComplianceTrend from "../../client/compliance-trend.jsx";
import { domainSectionHref } from "../../client/domain-sections.js";
import {
  formatAssessmentScore,
  formatOperatorTimestamp,
  Timestamp,
} from "../../client/presentation.jsx";

import { isSelectorVisible } from "./selector-visibility.js";

const FINDING_FILTERS = [
  { id: "all", label: "All" },
  { id: "action", label: "Need action" },
  { id: "passing", label: "Passing" },
  { id: "unavailable", label: "Could not run" },
  { id: "informational", label: "Informational" },
];

const STATUS_PRIORITY = {
  fail: 0,
  error: 1,
  warn: 2,
  skipped: 3,
  info: 4,
  pass: 5,
};

export default function AssessmentSurface({
  history,
  detail,
  selectorHealth,
  complianceTrend,
  onRangeChange,
  runControls = null,
}) {
  const policyDomain = detail?.policyDomain ?? selectorHealth.policyDomain;
  return (
    <div
      className="grid min-w-0 grid-cols-1 gap-6"
      data-feature="assessment-surface"
      data-v2-findings="assessments"
    >
      <header className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 max-w-full">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Domain posture
          </p>
          <h1 className="mt-1 truncate font-mono text-lg font-semibold text-ink">{policyDomain}</h1>
          <p className="mt-1 max-w-3xl text-sm text-ink-soft">
            Current findings, assessment history, report-observed DKIM selector health, and
            count-weighted aligned authentication over time.
          </p>
        </div>
        {runControls === null ? null : <div className="ml-auto">{runControls}</div>}
      </header>

      {detail === null ? null : (
        <>
          <AssessmentScorePanel detail={detail} history={history} />
          <AssessmentPostureTiles detail={detail} />
        </>
      )}

      {detail === null ? (
        <section
          className="border-l-2 border-strong bg-surface px-6 py-4"
          aria-labelledby="assessment-empty"
        >
          <h2 className="text-sm font-semibold text-ink" id="assessment-empty">
            No completed assessment yet
          </h2>
          <p className="mt-1 text-sm text-ink-soft">
            Queue an assessment, then return here when the run appears in the authenticated
            assessment history.
          </p>
        </section>
      ) : (
        <AssessmentDetails detail={detail} />
      )}
      <AssessmentHistory history={history} />
      <SelectorHealth response={selectorHealth} />
      <AssessmentTrend complianceTrend={complianceTrend} onRangeChange={onRangeChange} />
    </div>
  );
}

export function AssessmentScorePanel({ detail, history }) {
  const comparison = history.find((run) => run.runId === detail.runId);
  const score = detail.score.derivedScore;
  const findings = detail.groups.flatMap((group) => group.findings);
  const needAction = findings.filter((finding) =>
    new Set(["error", "fail", "warn"]).has(finding.status),
  ).length;
  const passing = findings.filter((finding) => finding.status === "pass").length;
  const unavailable = findings.filter((finding) => finding.status === "skipped").length;
  const comparisonNote =
    comparison?.scoreChange === null || comparison === undefined
      ? "No previous run"
      : `${formatChange(comparison.scoreChange)} vs previous run`;
  return (
    <section
      className="grid divide-y divide-border border-b border-border bg-surface sm:grid-cols-2 sm:divide-x sm:divide-y-0 xl:grid-cols-6"
      aria-label="Assessment score"
      data-v2-stat-strip="assessments"
    >
      <AssessmentStat label="Score" note={comparisonNote}>
        <span data-presentation="rounded-score">
          {score === null ? "Unavailable" : formatAssessmentScore(score)}
        </span>
        {score === null || detail.score.grade === null ? null : (
          <span className="ml-1 text-sm font-medium text-ink-soft">
            · grade {detail.score.grade}
          </span>
        )}
      </AssessmentStat>
      <AssessmentStat label="Derivation" note="earned weight over available">
        <span className="text-lg">
          {formatWeight(detail.score.earnedWeight)} / {formatWeight(detail.score.availableWeight)}
        </span>
      </AssessmentStat>
      <AssessmentStat label="Need action" note="failure, error and warning findings">
        {String(needAction)}
      </AssessmentStat>
      <AssessmentStat label="Passing" note={`of ${String(findings.length)} recorded checks`}>
        {String(passing)}
      </AssessmentStat>
      <AssessmentStat label="Could not run" note={skippedWording(detail.score.skippedCount)}>
        {String(unavailable)}
      </AssessmentStat>
      <AssessmentStat
        label="Outcome"
        note={
          comparison === undefined ? (
            `run ${String(detail.runId)}`
          ) : (
            <Timestamp value={comparison.startedAt} />
          )
        }
      >
        <span className="text-lg">{detail.outcome}</span>
      </AssessmentStat>
    </section>
  );
}

function AssessmentStat({ label, note, children }) {
  return (
    <div className="min-w-0 px-5 py-3">
      <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
        {label}
      </p>
      <p className="font-mono text-2xl font-semibold text-ink tabular-nums">{children}</p>
      <p className="font-mono text-xs text-ink-muted [overflow-wrap:anywhere]">{note}</p>
    </div>
  );
}

export function AssessmentPostureTiles({ detail }) {
  const findings = detail.groups
    .flatMap((group) => group.findings)
    .toSorted((left, right) => STATUS_PRIORITY[left.status] - STATUS_PRIORITY[right.status]);
  return (
    <section className="min-w-0" aria-labelledby="assessment-results-heading">
      <Tabs className="min-w-0 flex-col" defaultValue="all">
        <div className="flex flex-wrap items-center gap-3 border-b border-border bg-surface px-6 py-2">
          <h2 className="text-md font-semibold text-ink" id="assessment-results-heading">
            Assessment results
          </h2>
          <TabsList
            aria-label="Filter assessment findings"
            className="h-7 max-w-full justify-start overflow-x-auto"
          >
            {FINDING_FILTERS.map((filter) => (
              <TabsTrigger key={filter.id} value={filter.id}>
                {filter.label}
              </TabsTrigger>
            ))}
          </TabsList>
          <p className="ml-auto font-mono text-xs text-ink-muted">
            {String(findings.length)} checks · worst first · skipped excluded from the score
          </p>
        </div>
        {FINDING_FILTERS.map((filter) => {
          const visibleFindings = findings.filter((finding) =>
            findingMatchesFilter(finding, filter.id),
          );
          return (
            <TabsContent className="min-w-0" key={filter.id} value={filter.id}>
              {visibleFindings.length === 0 ? (
                <p
                  className="border-b border-border bg-surface px-6 py-8 text-sm text-ink-soft"
                  role="status"
                >
                  No findings match this filter.
                </p>
              ) : (
                <div className="divide-y divide-border border-b border-border bg-surface">
                  {visibleFindings.map((finding) => (
                    <AssessmentFinding
                      key={finding.checkId}
                      finding={finding}
                      policyDomain={detail.policyDomain}
                    />
                  ))}
                </div>
              )}
            </TabsContent>
          );
        })}
      </Tabs>
      <div
        className="mx-6 my-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 rounded-md border border-dashed border-strong px-3 py-2"
        role="note"
      >
        <InfoIcon aria-hidden="true" className="row-span-2 mt-0.5 size-4 text-ink-muted" />
        <strong className="text-sm font-medium text-ink">A skipped check is not a pass</strong>
        <span className="text-sm text-ink-muted">
          Skipped checks are excluded from both the numerator and the denominator of the score.
        </span>
      </div>
    </section>
  );
}

export function AssessmentHistory({ history }) {
  return (
    <section
      className="min-w-0 border-y border-border bg-surface"
      aria-labelledby="assessment-history-heading"
    >
      <div className="flex flex-wrap items-baseline gap-2 border-b border-border px-6 py-3">
        <h2 className="text-md font-semibold text-ink" id="assessment-history-heading">
          Assessment history
        </h2>
        <span className="font-mono text-xs text-ink-muted">
          Newest posture runs and score changes
        </span>
      </div>
      {history.length === 0 ? (
        <p className="px-6 py-8 text-sm text-ink-soft">
          No assessment runs are available for this domain.
        </p>
      ) : (
        <div
          className="w-full max-w-full overflow-x-auto"
          role="region"
          tabIndex={0}
          aria-label="Scrollable assessment history table"
        >
          <table className="w-full min-w-2xl border-collapse text-sm">
            <caption className="sr-only">Newest posture runs and score changes</caption>
            <thead className="text-left text-xs text-ink-muted">
              <tr className="border-b border-border">
                <th className="h-7 px-6 font-medium" scope="col">
                  Started
                </th>
                <th className="h-7 px-2 font-medium" scope="col">
                  Outcome
                </th>
                <th className="h-7 px-2 text-right font-medium" scope="col">
                  Score
                </th>
                <th className="h-7 px-2 text-right font-medium" scope="col">
                  Change
                </th>
                <th className="h-7 px-6 font-medium" scope="col">
                  Runs
                </th>
              </tr>
            </thead>
            <tbody>
              {history.map((run) => (
                <tr
                  className="h-(--row-table) border-b border-border last:border-0 hover:bg-hover"
                  key={run.runId}
                  data-outcome={run.outcome}
                >
                  <th className="px-6 text-left font-mono text-xs font-medium" scope="row">
                    <a
                      className="inline-link"
                      href={`/assessments?policyDomain=${encodeURIComponent(run.policyDomain)}&runId=${run.runId}`}
                    >
                      <Timestamp value={run.startedAt} />
                    </a>
                  </th>
                  <td className="px-2 text-ink-soft">{run.outcome}</td>
                  <td className="px-2 text-right font-mono tabular-nums">
                    {formatScore(run.score, run.grade)}
                  </td>
                  <td className="px-2 text-right font-mono tabular-nums">
                    {formatChange(run.scoreChange)}
                  </td>
                  <td className="px-6 text-ink-muted">
                    {run.repeatCount === 1
                      ? "1 run"
                      : `${run.repeatCount} identical consecutive runs`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function AssessmentDetails({ detail }) {
  return (
    <section
      className="border-y border-border bg-surface"
      aria-labelledby="check-catalogue-heading"
    >
      <details>
        <summary
          className="cursor-pointer px-6 py-3 text-md font-semibold text-ink"
          id="check-catalogue-heading"
        >
          Check catalogue
        </summary>
        <div className="divide-y divide-border border-t border-border">
          {detail.catalogue.map((entry) => (
            <article className="grid gap-2 px-6 py-4" id={entry.anchor} key={entry.checkId}>
              <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                {entry.category} · {entry.severity}
              </p>
              <h3 className="text-sm font-semibold text-ink">{entry.title}</h3>
              <p className="text-sm text-ink-soft">{entry.rationale}</p>
              <p className="text-sm text-ink-soft">
                <strong className="font-medium text-ink">Recommended fix:</strong>{" "}
                {entry.remediation}
              </p>
            </article>
          ))}
        </div>
      </details>
    </section>
  );
}

// Kept as a compatibility export for callers that render the result block on
// its own. AssessmentSurface uses the TrustHeader sections above directly.
export function AssessmentResults({ detail, history = [] }) {
  return (
    <>
      <AssessmentScorePanel detail={detail} history={history} />
      <AssessmentPostureTiles detail={detail} />
      <AssessmentDetails detail={detail} />
    </>
  );
}

// Only the historical SPF lookup writer's labelled representation is interpreted.
function readableFindingDetail(finding) {
  const text = finding.detail;
  if (finding.checkId !== "spf-lookup-count" || !text.includes("Global lookup tree:")) {
    return text;
  }
  const unavailable =
    "Historical SPF detail unavailable: the stored lookup explanation could not be read safely. The recorded outcome and lookup count are unchanged.";
  if (text.length > 65_536) return unavailable;
  const match =
    /^(?:(A recursive include or redirect loop is a permanent error\.|The shared evaluation budget was exceeded\.) )?Global lookup tree: (.+) Lookup-cost attribution: (.+)\. Review-only remediation: (.+)\.$/s.exec(
      text,
    );
  if (match === null) return unavailable;
  try {
    const reason = match[1];
    const tree = JSON.parse(match[2]);
    const rows = JSON.parse(match[3]);
    const proposal = JSON.parse(match[4]);
    if (
      tree === null ||
      typeof tree !== "object" ||
      Array.isArray(tree) ||
      !Array.isArray(tree.terms) ||
      !Array.isArray(rows) ||
      rows.length > 512 ||
      proposal === null ||
      typeof proposal !== "object" ||
      proposal.safeToPublish !== false ||
      !rows.every(
        (row) =>
          row !== null &&
          typeof row === "object" &&
          typeof row.term === "string" &&
          row.term.length <= 2048 &&
          (row.kind === "include" || row.kind === "redirect") &&
          (row.directLookupTerms === 0 || row.directLookupTerms === 1) &&
          Number.isSafeInteger(row.descendantLookupTerms) &&
          row.descendantLookupTerms >= 0 &&
          Number.isSafeInteger(row.totalLookupTerms) &&
          row.totalLookupTerms === row.directLookupTerms + row.descendantLookupTerms,
      )
    )
      return unavailable;
    const count = /^(\d+) lookup terms?$/.exec(finding.observed ?? "")?.[1];
    const lines = [
      ...(reason === undefined ? [] : [reason]),
      `DNS lookup budget: ${count ?? "count unavailable"} / 10 terms.`,
      "Lookup-cost attribution: nested costs overlap; do not sum these rows.",
      ...rows
        .slice(0, 100)
        .map(
          (row) =>
            `${row.term}: ${row.totalLookupTerms} lookup term${row.totalLookupTerms === 1 ? "" : "s"} (${row.directLookupTerms} direct + ${row.descendantLookupTerms} descendants).`,
        ),
      ...(rows.length === 0 ? ["No include or redirect terms were evaluated."] : []),
      "Review-only remediation: not safe to publish automatically. Historical draft details are unavailable; run a new assessment for a current review draft.",
    ];
    const output = lines.join("\n");
    return output.length > 16_000 || rows.length > 100
      ? `${output.slice(0, 15_900)}\nFurther SPF detail omitted because the display limit was reached.`
      : output;
  } catch {
    return unavailable;
  }
}

const scientificAddressCount = new Intl.NumberFormat("en-GB", {
  notation: "scientific",
  maximumSignificantDigits: 3,
});
const exactAddressCount = new Intl.NumberFormat("en-GB");

function readableAddressCount(digits) {
  const count = BigInt(digits);
  if (count < 1_000_000n) return exactAddressCount.format(count);
  const [mantissa, exponent] = scientificAddressCount.format(count).split("E");
  return `≈${mantissa} × 10^${exponent}`;
}

function FindingObservation({ finding }) {
  const observed = finding.observed;
  const addressSpace =
    finding.checkId === "spf-address-space"
      ? /^(\d{1,39}) IPv4 and (\d{1,39}) IPv6 addresses statically enumerable$/u.exec(observed)
      : null;
  const readable =
    addressSpace === null
      ? observed
      : `${readableAddressCount(addressSpace[1])} IPv4 and ${readableAddressCount(addressSpace[2])} IPv6 addresses statically enumerable`;
  return (
    <>
      <code className="block rounded-md border border-border bg-canvas px-2 py-1 font-mono text-xs text-ink-soft [overflow-wrap:anywhere]">
        {readable}
      </code>
      {addressSpace !== null && readable.includes("≈") ? (
        <details className="mt-1 text-xs text-ink-soft [overflow-wrap:anywhere]">
          <summary className="w-fit cursor-pointer">Exact address counts</summary>
          <code>{observed}</code>
        </details>
      ) : null}
    </>
  );
}

function findingControl(checkId) {
  switch (checkId) {
    case "spf-record":
    case "spf-lookup-count":
    case "spf-policy-strength":
    case "spf-address-space":
      return { section: "hosted-spf", label: "Review Hosted SPF" };
    case "dkim-observed-selector-records":
      return { section: "dkim-keys", label: "Review DKIM keys" };
    case "dmarc-policy":
    case "dmarc-external-destination":
    case "tls-reporting":
      return { section: "", label: "Review DNS records" };
    case "tls-mta-sts":
      return { section: "", label: "Review MTA-STS in Records" };
    case "bimi-record-logo":
    case "bimi-certificate":
      return { section: "bimi", label: "Review Hosted BIMI" };
    default:
      return null;
  }
}

function AssessmentFinding({ finding, policyDomain }) {
  const outcome = outcomePresentation(finding.status);
  const control =
    finding.status === "fail" || finding.status === "warn" ? findingControl(finding.checkId) : null;
  return (
    <article
      aria-label={`${outcome.word}, ${finding.title}`}
      className="grid min-w-0 gap-4 px-6 py-4 lg:grid-cols-[11.5rem_minmax(0,1fr)_16.25rem] lg:gap-5"
      data-category={finding.category}
      data-status={finding.status}
      data-severity={finding.severity}
    >
      <div className="grid content-start gap-1">
        <AssessmentStatusWord status={finding.status} />
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          {finding.category} · {finding.severity}
        </p>
        <p className="font-mono text-2xs text-ink-muted">{finding.checkId}</p>
      </div>
      <div className="min-w-0">
        <h3 className="text-sm font-semibold text-ink">{finding.title}</h3>
        {finding.status === "skipped" ? (
          <p className="mt-1 text-sm text-ink-soft" role="note">
            <strong className="font-medium text-ink">Skipped - not a pass.</strong>{" "}
            {finding.skipReason}
          </p>
        ) : finding.detail === null ? null : (
          <p className="mt-1 text-sm whitespace-pre-line text-ink-soft [overflow-wrap:anywhere]">
            {readableFindingDetail(finding)}
          </p>
        )}
        {finding.observed === null && finding.expected === null ? null : (
          <dl className="mt-3 grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2 gap-y-1">
            {finding.observed === null ? null : (
              <>
                <dt className="pt-1 font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                  Observed
                </dt>
                <dd>
                  <FindingObservation finding={finding} />
                </dd>
              </>
            )}
            {finding.expected === null ? null : (
              <>
                <dt className="pt-1 font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                  Expected
                </dt>
                <dd>
                  <code className="block rounded-md border border-border bg-canvas px-2 py-1 font-mono text-xs text-ink-soft [overflow-wrap:anywhere]">
                    {finding.expected}
                  </code>
                </dd>
              </>
            )}
          </dl>
        )}
      </div>
      <div className="grid content-start gap-2">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Recommended fix
        </p>
        <p className="text-sm text-ink-soft">{finding.remediation}</p>
        {control === null ? null : (
          <a
            className="inline-link text-sm"
            href={domainSectionHref(policyDomain, control.section)}
          >
            {control.label}
          </a>
        )}
        <a
          className="inline-link text-sm"
          href={`#${finding.catalogueAnchor}`}
          onClick={revealCatalogueEntry}
        >
          Read this check
        </a>
      </div>
    </article>
  );
}

function revealCatalogueEntry(event) {
  const anchor = event.currentTarget.getAttribute("href");
  if (anchor === null || !anchor.startsWith("#")) return;
  const target = event.currentTarget.ownerDocument.getElementById(anchor.slice(1));
  const catalogue = target?.closest("details");
  if (catalogue !== null && catalogue !== undefined) catalogue.open = true;
}

function AssessmentStatusWord({ status }) {
  const outcome = outcomePresentation(status);
  return <StatusWord data-v2-status-word={status} status={outcome.tone} label={outcome.word} />;
}

export function SelectorHealth({ response }) {
  const selectors = response.selectors.filter(isSelectorVisible);
  const hiddenCount = response.selectors.length - selectors.length;
  const isFailure = (selector) =>
    selector.discoverySources.includes("report-observed") &&
    ["missing", "absent", "invalid", "revoked"].includes(selector.dnsState);
  return (
    <section
      className="min-w-0 border-y border-border bg-surface"
      aria-labelledby="selector-health-heading"
    >
      <div className="border-b border-border px-6 py-3">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Report-observed evidence
        </p>
        <h2 className="text-md font-semibold text-ink" id="selector-health-heading">
          DKIM selector health
        </h2>
      </div>
      <aside
        className="mx-6 my-4 border-l-2 border-strong px-4 py-3 text-sm text-ink-soft"
        role="note"
        data-best-effort={String(response.catalogueCoverage.bestEffort)}
        data-complete={String(response.catalogueCoverage.complete)}
      >
        <strong className="font-medium text-ink">
          Best-effort, incomplete selector catalogue.
        </strong>{" "}
        {response.catalogueCoverage.limitation}
      </aside>
      {hiddenCount > 0 ? (
        <p className="px-6 pb-4 text-sm text-ink-soft" role="status">
          {hiddenCount} catalogue-only selector probe
          {hiddenCount === 1 ? "" : "s"} without key evidence. These are not observed signing
          selectors or DKIM failures.
        </p>
      ) : null}
      {selectors.length === 0 ? (
        <p className="px-6 pb-6 text-sm text-ink-soft">
          No report-observed or catalogue-discovered selectors are available. This is not evidence
          that the domain has no selectors.
        </p>
      ) : (
        <div
          className="w-full max-w-full overflow-x-auto"
          role="region"
          tabIndex={0}
          aria-label="Scrollable DKIM selector health table"
        >
          <table className="w-full min-w-4xl border-collapse text-sm">
            <caption className="sr-only">
              Report-weighted selector results and current DNS posture
            </caption>
            <thead className="text-left text-xs text-ink-muted">
              <tr className="border-y border-border">
                <th className="h-7 px-6 font-medium" scope="col">
                  Selector
                </th>
                <th className="h-7 px-2 font-medium" scope="col">
                  Discovery source
                </th>
                <th className="h-7 px-2 font-medium" scope="col">
                  First / last seen
                </th>
                <th className="h-7 px-2 font-medium" scope="col">
                  Pass rate
                </th>
                <th className="h-7 px-2 font-medium" scope="col">
                  DNS and key
                </th>
                <th className="h-7 px-6 font-medium" scope="col">
                  Rotation
                </th>
              </tr>
            </thead>
            <tbody>
              {selectors.map((selector) => (
                <tr
                  className="h-(--row-table) border-b border-border last:border-0 hover:bg-hover"
                  key={selector.selector}
                  data-dns-state={selector.dnsState}
                  data-alert={isFailure(selector) ? "critical" : "none"}
                >
                  <th className="px-6 text-left" scope="row">
                    <code>{selector.selector}</code>
                  </th>
                  <td className="px-2">
                    {selector.discoverySources
                      .map((source) => discoverySource(source, selector.catalogueOperator))
                      .join(", ")}
                    {selector.sourceIps.length === 0 ? null : (
                      <small className="block font-mono text-ink-muted">
                        {selector.sourceIps.join(", ")}
                      </small>
                    )}
                  </td>
                  <td className="px-2 font-mono text-xs">
                    {formatEpoch(selector.firstSeen)} / {formatEpoch(selector.lastSeen)}
                  </td>
                  <td className="px-2 font-mono text-xs tabular-nums">
                    {formatRate(selector.passRate)}
                    {selector.passRateHistory.length === 0 ? null : (
                      <details>
                        <summary>Daily history</summary>
                        <ul>
                          {selector.passRateHistory.map((point) => (
                            <li key={point.date}>
                              {point.date}: {formatRate(point.passRate)} ({point.passMessages}/
                              {point.totalMessages})
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </td>
                  <td className="px-2">
                    {isFailure(selector) ? (
                      <strong className="font-medium text-fail">
                        {selector.dnsRecordMissing
                          ? "DNS record missing - mail using this selector fails DKIM"
                          : "No valid key - mail using this report-observed selector fails DKIM"}
                      </strong>
                    ) : selector.dnsState === "ambiguous" ? (
                      <strong className="font-medium text-warn">
                        DNS answers are ambiguous
                        {selector.snapshotEvidence === null ||
                        selector.snapshotEvidence === undefined
                          ? ""
                          : ` (${String(selector.snapshotEvidence.answerCount)} TXT records)`}
                      </strong>
                    ) : selector.dnsState === "unresolved" ? (
                      <strong className="font-medium text-warn">DNS lookup was unresolved</strong>
                    ) : (
                      <span>{selector.dnsState}</span>
                    )}
                    <small className="block text-ink-muted">{selector.keyStrength.label}</small>
                  </td>
                  <td className="px-6">{rotationLabel(selector.rotationStale)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function AssessmentTrend({ complianceTrend, onRangeChange }) {
  return (
    <section className="min-w-0 border-y border-border bg-surface" aria-labelledby="trend-heading">
      <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-border px-6 py-3">
        <div className="min-w-0 max-w-full">
          <h2
            className="text-md font-semibold text-ink [overflow-wrap:anywhere]"
            id="trend-heading"
          >
            Aligned authentication, {complianceTrend.policyDomain}
          </h2>
          <p className="font-mono text-xs text-ink-muted">
            Last {complianceTrend.rangeDays} days · count-weighted
          </p>
        </div>
        <div className="max-w-2xl text-xs text-ink-muted">
          <p role="note">{complianceTrend.coverage.limitation}</p>
          {complianceTrend.coverage.reportInclusionMessageCounts?.operatorIncluded > 0 ? (
            <p role="note">
              {complianceTrend.coverage.operatorIncludedNotAuthentic}{" "}
              {complianceTrend.coverage.reportInclusionMessageCounts.operatorIncluded} messages in
              this trend were operator-included.
            </p>
          ) : null}
        </div>
      </div>
      <div className="px-6 py-4">
        <ComplianceTrend
          points={complianceTrend.points}
          rangeDays={complianceTrend.rangeDays}
          onRangeChange={onRangeChange}
        />
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-border px-6 py-3 text-sm text-ink-soft">
        <span>Aligned pass rate</span>
        <span>{trendEndpoints(complianceTrend.points)}</span>
      </div>
    </section>
  );
}

function findingMatchesFilter(finding, filter) {
  switch (filter) {
    case "action":
      return finding.status === "error" || finding.status === "fail" || finding.status === "warn";
    case "passing":
      return finding.status === "pass";
    case "unavailable":
      return finding.status === "skipped";
    case "informational":
      return finding.status === "info";
    default:
      return true;
  }
}

/** @returns {{ tone: import("@m7kni/ui").StatusWordStatus, word: string }} */
function outcomePresentation(status) {
  switch (status) {
    case "pass":
      return { tone: "ok", word: "Pass" };
    case "warn":
      return { tone: "warn", word: "Warning" };
    case "fail":
      return { tone: "fail", word: "Fail" };
    case "error":
      return { tone: "fail", word: "Error" };
    case "skipped":
      return { tone: "info", word: "Skipped" };
    case "info":
      return { tone: "info", word: "Information" };
    default:
      return { tone: "info", word: "Unknown" };
  }
}

function skippedWording(count) {
  if (count === 0) return "No checks were skipped.";
  return `${count} ${count === 1 ? "check was" : "checks were"} skipped and excluded from both the numerator and the denominator.`;
}

function formatWeight(weight) {
  return weight.toFixed(2);
}

function discoverySource(source, catalogueOperator) {
  if (source === "report-observed") return "Report observed";
  if (source === "operator") return "Operator added";
  return `Catalogue probe${catalogueOperator === null ? "" : ` (${catalogueOperator})`}`;
}

function formatScore(score, grade) {
  if (score === null) return "Not available";
  return `${formatAssessmentScore(score)}${grade === null ? "" : ` · ${grade}`}`;
}

function formatChange(change) {
  if (change === null) return "No comparison";
  return formatAssessmentScore(change, { signed: true });
}

function formatEpoch(epoch) {
  return epoch === null
    ? "Not observed"
    : formatOperatorTimestamp(new Date(epoch * 1_000).toISOString());
}

function formatRate(rate) {
  return rate === null ? "Not observed" : `${rate.toFixed(2)}%`;
}

function trendEndpoints(points) {
  const reported = points.filter((point) => !point.gap && point.alignedPassRate !== null);
  if (reported.length === 0) return "No reported values";
  const first = reported[0].alignedPassRate;
  const last = reported[reported.length - 1].alignedPassRate;
  return `${formatTrendRate(first)} → ${formatTrendRate(last)}`;
}

function formatTrendRate(rate) {
  return rate === null ? "Not available" : `${rate.toFixed(1)}%`;
}

function rotationLabel(stale) {
  if (stale === null) return "Not assessed";
  return stale ? "Stale rotation" : "Within rotation window";
}
