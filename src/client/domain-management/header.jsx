import { ArrowLeftIcon, CaretLeftIcon, CaretRightIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef } from "react";

import { DOMAIN_SECTIONS } from "../domain-sections.js";
import { isCapabilityUnavailable, useInstanceCapabilities } from "../instance-capabilities.jsx";
import { DomainHealthChip } from "./list.jsx";
import { useLoad } from "../surface-shared.jsx";
import { fetchDomain, fetchLatestDomainAssessment } from "./requests.js";

const tabs = [
  { path: "", label: "Records" },
  ...DOMAIN_SECTIONS,
  { path: "exit", label: "Exit and portability" },
];
const gradeLabels = new Set(["A", "B", "C", "D", "F"]);

export const delegationExitHref = (domain) => `/domains/${encodeURIComponent(domain)}/exit`;

async function loadLatestGrade(domain, signal) {
  const { assessments } = await fetchLatestDomainAssessment(domain, signal);
  const latest = assessments?.[0];
  return latest?.policyDomain === domain && gradeLabels.has(latest.grade)
    ? latest.grade
    : "Not available";
}

async function loadHealth(domain, signal) {
  const data = await fetchDomain(domain, signal);
  if (data?.domain?.domain !== domain) throw new Error("Invalid domain summary.");
  return data.domain.health ?? null;
}

export function DomainHeader({
  domain,
  health = undefined,
  healthFailed = false,
  section = "",
  onDomainScope = undefined,
}) {
  const capabilities = useInstanceCapabilities();
  const visibleTabs = tabs.filter(
    ({ path }) =>
      path !== "hosted-spf" || !isCapabilityUnavailable(capabilities, "dns_publication"),
  );
  const base = `/domains/${encodeURIComponent(domain)}`;
  const nav = useRef(null);
  const currentLink = useRef(null);
  const headingClass = "record-title break-all font-semibold text-ink";
  const needsHealth = section !== "";
  const latestGrade = useLoad(useCallback((signal) => loadLatestGrade(domain, signal), [domain]));
  const loadedHealth = useLoad(
    useMemo(
      () => (needsHealth ? (signal) => loadHealth(domain, signal) : null),
      [domain, needsHealth],
    ),
  );
  useEffect(() => {
    if (loadedHealth.status === "ready") onDomainScope?.(domain);
  }, [domain, loadedHealth.status, onDomainScope]);
  useEffect(() => {
    const strip = nav.current;
    const active = currentLink.current;
    if (!strip || !active) return;
    const bounds = strip.getBoundingClientRect();
    const middle = active.getBoundingClientRect();
    if (middle.left < bounds.left || middle.right > bounds.right)
      strip.scrollLeft += middle.left - bounds.left;
  }, [section]);

  function scrollSections(direction) {
    const strip = nav.current;
    strip.scrollBy({ left: direction * strip.clientWidth * 0.8 });
  }

  const resolvedHealth = loadedHealth.status === "ready" ? loadedHealth.data : health;
  const healthUnavailable = healthFailed || loadedHealth.status === "error";
  const assessmentHref = `/assessments?policyDomain=${encodeURIComponent(domain)}`;
  return (
    <header className="grid min-w-0 gap-3 pb-4">
      <a
        className="inline-link inline-flex w-fit items-center gap-1 text-sm text-ink"
        href="/domains"
      >
        <ArrowLeftIcon weight="bold" aria-hidden="true" size={14} />
        Back to domains
      </a>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {section === "" ? (
          <h1 className={headingClass}>{domain}</h1>
        ) : (
          <p className={headingClass}>{domain}</p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-sm border border-border bg-surface px-2 py-1 text-xs text-ink">
            {healthUnavailable ? (
              "DNS status unavailable"
            ) : resolvedHealth === undefined ? (
              "Loading DNS status…"
            ) : (
              <DomainHealthChip health={resolvedHealth} />
            )}
          </span>
          <a
            className="inline-link rounded-sm border border-border bg-surface px-2 py-1 text-xs font-medium text-ink"
            href={assessmentHref}
          >
            Latest grade:{" "}
            {latestGrade.status === "error" ? "Unavailable" : (latestGrade.data ?? "Loading…")}
          </a>
        </div>
      </div>
      <nav
        className="flex min-w-0 max-w-full items-center gap-1 border-b border-border pb-2"
        aria-label="Domain sections"
      >
        <button
          type="button"
          aria-label="Show earlier domain sections"
          onClick={() => scrollSections(-1)}
          className="shrink-0 rounded-md border border-strong p-2 hover:bg-hover"
        >
          <CaretLeftIcon weight="bold" aria-hidden="true" size={16} />
        </button>
        <div className="flex min-w-0 gap-1 overflow-x-auto px-1 py-1" ref={nav}>
          {visibleTabs.map(({ path, label }) => (
            <a
              aria-current={section === path ? "page" : undefined}
              className="shrink-0 rounded-md px-3 py-2 text-md whitespace-nowrap text-ink hover:bg-hover aria-[current=page]:bg-nav aria-[current=page]:text-on-nav aria-[current=page]:font-semibold"
              href={path === "exit" ? delegationExitHref(domain) : path ? `${base}/${path}` : base}
              key={path}
              ref={section === path ? currentLink : undefined}
            >
              {label}
            </a>
          ))}
        </div>
        <button
          type="button"
          aria-label="Show later domain sections"
          onClick={() => scrollSections(1)}
          className="shrink-0 rounded-md border border-strong p-2 hover:bg-hover"
        >
          <CaretRightIcon weight="bold" aria-hidden="true" size={16} />
        </button>
      </nav>
    </header>
  );
}
