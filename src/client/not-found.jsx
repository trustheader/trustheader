import { calloutClass } from "./shell-primitives.jsx";

export default function NotFoundPage() {
  return (
    <section
      aria-labelledby="not-found-heading"
      className={calloutClass({ density: "none", className: "grid max-w-xl gap-4 px-6 py-5" })}
      data-screen="not-found"
      data-v2-states="not-found"
    >
      <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">404</p>
      <h1 id="not-found-heading" className="text-lg font-semibold text-ink">
        Page not found
      </h1>
      <p className="text-sm text-ink-soft">
        The address may be mistyped, or the page may have moved.
      </p>
      <a
        className="inline-flex w-fit items-center justify-center rounded-sm bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
        href="/"
      >
        Return to overview
      </a>
    </section>
  );
}
