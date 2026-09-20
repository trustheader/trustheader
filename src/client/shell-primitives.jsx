import { Skeleton, Button as UiButton } from "@m7kni/ui";
import { CircleNotchIcon, WarningIcon } from "@phosphor-icons/react";

export function Button({ intent = "primary", className = "", children, ...props }) {
  const variant = intent === "primary" ? "default" : intent;
  return (
    <UiButton className={className} size="sm" variant={variant} {...props}>
      {children}
    </UiButton>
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
  // `border-strong` appeared at 36 sites and `border-border-strong` at 10. They are the same
  // colour - the theme sets `--color-strong: var(--color-border-strong)` - so this normalises to
  // the spelling that already dominated. It is the sweep's only rendered-class change.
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
export function Callout({ as: Element = "div", className = "", children, ...options }) {
  const { tone, density, surface, ...rest } = options;
  return (
    <Element className={calloutClass({ tone, density, surface, className })} {...rest}>
      {children}
    </Element>
  );
}

/**
 * The inline form error: `border-l-2 border-fail px-3 text-fail` with `role="alert"`, which three
 * screens had written out identically. Not a Callout - it carries no background, sits against the
 * field it describes, and its role is always alert.
 *
 * Deliberately no `text-sm`: two of the three sites inherit the base size and one sets `text-sm`,
 * and folding that in would shrink two error messages with no deployed browser evidence available
 * to check the result. The size is worth settling once this is visible in a browser; until then
 * roles.jsx keeps passing its own.
 */
export function FieldError({ className = "", children, ...props }) {
  return (
    <p
      className={["border-l-2 border-fail px-3 text-fail", className].filter(Boolean).join(" ")}
      role="alert"
      {...props}
    >
      {children}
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
    <span className="v2-avatar" aria-label={name}>
      {initials}
    </span>
  );
}
