import { Skeleton, Button as UiButton } from "@m7kni/ui";
import { CircleNotchIcon, WarningIcon } from "@phosphor-icons/react";

/** @param {React.ButtonHTMLAttributes<HTMLButtonElement> & {intent?: "primary"|"secondary"|"destructive"|"ghost"|"outline", as?: "a"|"button", href?:string, download?:boolean}} props */
export function Button({ intent = "primary", as, href, download, children, ...props }) {
  const variant = intent === "primary" ? "default" : intent;
  return (
    <UiButton
      variant={variant}
      {...props}
      {...(as === "a"
        ? {
            nativeButton: false,
            render: (
              // The library gives every non-native button this role, but this one goes somewhere.
              // biome-ignore lint/a11y/noRedundantRoles: replaces the role the library adds
              <a href={href} download={download} role="link">
                {children}
              </a>
            ),
          }
        : {})}
    >
      {children}
    </UiButton>
  );
}

/** @param {React.ComponentPropsWithRef<"form"> & {as?: "section" | "form", variant?:string}} props */
export function Surface({
  as: Tag = "section",
  className = "",
  variant = "default",
  children,
  ...props
}) {
  return (
    <Tag
      className={`${variant === "flush" ? "" : "rounded-xl border border-border bg-surface p-5"} ${className}`.trim()}
      {...props}
    >
      {children}
    </Tag>
  );
}

/** A full-width band between two rules: the plain panel of the domain pages. */
export function Region({ children, ...props }) {
  return (
    <section className="border-y border-border bg-surface px-6 py-4" {...props}>
      {children}
    </section>
  );
}

/** A table that scrolls sideways on its own. `className` sets the table's minimum width. */
export function TableRegion({ label, className, children }) {
  return (
    <div
      aria-label={label}
      className={`w-full max-w-full overflow-x-auto border-y border-border bg-surface focus-visible:outline-1 focus-visible:outline-ring focus-visible:ring-3 focus-visible:ring-ring/50 [&_table]:w-full [&_table]:border-collapse [&_table]:text-ink-soft [&_caption]:sr-only [&_th]:h-8 [&_th]:px-3 [&_th]:text-left [&_th]:text-xs [&_th]:font-medium [&_thead_th]:text-ink-muted [&_tbody_th]:text-ink [&_td]:h-10 [&_td]:px-3 [&_td]:text-sm [&_tbody_tr]:border-t [&_tbody_tr]:border-border ${className}`}
      role="region"
      tabIndex={0}
    >
      {children}
    </div>
  );
}

export function EmptySurface({ title, action = null, children }) {
  return (
    <section className={calloutClass()} role="status">
      <h2 className="text-sm font-semibold text-ink">{title}</h2>
      <div className="mt-1 text-sm text-ink-soft">{children}</div>
      {action === null ? null : <div className="mt-3">{action}</div>}
    </section>
  );
}

/**
 * The left-accent callout, which the console had reimplemented inline at 73 sites in 16 different
 * class strings. The variation was accidental, not meaningful: the same status message would be
 * `px-6 py-4` on one surface and `px-4 py-3` on the next.
 *
 * Emits the same Tailwind utilities those sites already used, rather than a `v2-` class, so the
 * rendered output is identical for the shape that dominates and every difference is a deliberate
 * prop rather than a drifted string.
 */
const CALLOUT_TONE = {
  // `@m7kni/ui/theme.css` exposes `--color-strong: var(--color-border-strong)`, so `border-strong`
  // is the valid utility name (the raw CSS variable name generates no Tailwind utility).
  neutral: "border-strong",
  warn: "border-warn",
  fail: "border-fail",
  ok: "border-ok",
};

const CALLOUT_DENSITY = {
  comfortable: "px-6 py-4",
  compact: "px-4 py-3",
  tight: "px-4 py-2",
  none: "",
};

const CALLOUT_SURFACE = {
  surface: "bg-surface",
  canvas: "bg-canvas",
  raised: "bg-raised",
  none: "",
};

/**
 * The class string on its own, for the existing sites. They keep their own element, role and aria
 * wiring - which is per-site and correct - and give up only the drifted class string. Converting
 * them to the component below would mean rewriting closing tags at 73 sites with no deployed
 * browser evidence available to catch a mistake, which is not a trade worth making for markup that
 * is already right.
 */
export function calloutClass({
  tone = "neutral",
  density = "comfortable",
  surface = "surface",
  className = "",
} = {}) {
  return [
    "border-l-2",
    CALLOUT_TONE[tone],
    CALLOUT_SURFACE[surface],
    CALLOUT_DENSITY[density],
    className,
  ]
    .filter(Boolean)
    .join(" ");
}

/** The same thing as an element, for new callers. */
export function Callout({
  as: Element = /** @type {React.ElementType} */ ("div"),
  className = "",
  children,
  ...options
}) {
  const { tone, density, surface, ...rest } = options;
  return (
    <Element className={calloutClass({ tone, density, surface, className })} {...rest}>
      {children}
    </Element>
  );
}

export function FieldError({
  className = "",
  children = undefined,
  message = undefined,
  ...props
}) {
  const validation = message !== undefined;
  return (
    <p
      {...props}
      className={
        validation
          ? "min-h-[2lh] min-w-0 wrap-anywhere text-xs text-fail"
          : ["border-l-2 border-fail px-3 text-fail", className].filter(Boolean).join(" ")
      }
      role={validation ? undefined : "alert"}
    >
      {message ?? children}
    </p>
  );
}

export function ErrorState({ title, children, action = null }) {
  return (
    <section className="v2-state v2-error" role="alert">
      <WarningIcon aria-hidden="true" size={16} />
      <div>
        <h2>{title}</h2>
        <div>{children}</div>
        {action}
      </div>
    </section>
  );
}

export function RouteLoadingState({ label = "Loading this view" }) {
  return (
    <section className="v2-route-loading" aria-live="polite">
      <Skeleton aria-label={label} className="h-24 w-full" role="status" />
      <span className="v2-route-loading-label">
        <CircleNotchIcon aria-hidden="true" size={16} />
        The authenticated view is loading.
      </span>
    </section>
  );
}

export function Avatar({ name }) {
  const initials = name
    .split(/\s+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return (
    <span className="v2-avatar" aria-hidden="true">
      {initials}
    </span>
  );
}
