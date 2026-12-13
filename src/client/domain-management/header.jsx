import { ArrowLeftIcon, CaretLeftIcon, CaretRightIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";

import { DOMAIN_SECTIONS } from "../domain-sections.js";
import { DomainHealthChip } from "./list.jsx";
import { fetchDomain, fetchLatestDomainAssessment, scheduleDomainRead } from "./requests.js";

const tabs = [
  { path: "", label: "Records" },
  ...DOMAIN_SECTIONS,
  { path: "exit", label: "Exit and portability" },
];
const gradeLabels = new Set(["A", "B", "C", "D", "F"]);

export const delegationExitHref = (domain) => `/domains/${encodeURIComponent(domain)}/exit`;

export function DomainHeader({ domain, health = undefined, healthFailed = false, section = "" }) {
  const base = `/domains/${encodeURIComponent(domain)}`;
  const [loadedHealth, setLoadedHealth] = useState(null);
  const [latestGrade, setLatestGrade] = useState(null);
  const nav = useRef(null);
  const currentLink = useRef(null);
  const headingClass = "record-title break-all font-semibold text-ink";
  const needsHealth = section !== "";
  useEffect(() => {
    return scheduleDomainRead(async (signal) => {
      try {
        const { assessments } = await fetchLatestDomainAssessment(domain, signal);
        const latest = assessments?.[0];
        if (signal.aborted) return;
        setLatestGrade({
          domain,
          text:
            latest?.policyDomain === domain && gradeLabels.has(latest.grade)
              ? latest.grade
              : "Not available",
        });
      } catch {
        if (!signal.aborted) setLatestGrade({ domain, text: "Unavailable" });
      }
    });
  }, [domain]);
  useEffect(() => {
    if (!needsHealth) return undefined;
    return scheduleDomainRead(async (signal) => {
      try {
        const data = await fetchDomain(domain, signal);
        if (data?.domain?.domain !== domain) throw new Error("Invalid domain summary.");
        if (!signal.aborted) setLoadedHealth({ domain, health: data.domain.health ?? null });
      } catch {
        if (!signal.aborted) setLoadedHealth({ domain, unavailable: true });
      }
    });
  }, [domain, needsHealth]);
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

  const resolvedHealth =
    needsHealth && loadedHealth?.domain === domain ? loadedHealth.health : health;
  const healthUnavailable =
    healthFailed || (needsHealth && loadedHealth?.domain === domain && loadedHealth.unavailable);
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
            Latest grade: {latestGrade?.domain === domain ? latestGrade.text : "Loading…"}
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
          {tabs.map(({ path, label }) => (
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
