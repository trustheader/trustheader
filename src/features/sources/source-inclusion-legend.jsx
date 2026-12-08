import { sourceInclusionCopy } from "../../shared/operator-copy.ts";

/** Explain the report inclusion states once above the counts or rows that use them. */
export function SourceInclusionLegend() {
  return (
    <section
      aria-label={sourceInclusionCopy.heading}
      className="border-s-2 border-strong bg-surface px-4 py-3 text-sm text-ink-soft"
    >
      <h2 className="font-semibold text-ink">{sourceInclusionCopy.heading}</h2>
      <p>{sourceInclusionCopy.explanation}</p>
    </section>
  );
}
