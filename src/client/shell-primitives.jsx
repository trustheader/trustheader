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
