import { AlertTriangle, CircleHelp, LoaderCircle } from "lucide-react";
import { useId } from "react";

const statusGlyphs = {
  success: "✓",
  warn: "△",
  ember: "!",
  info: "i",
  neutral: "?",
};

export function Icon({ icon: IconComponent, label = null, size = 18, ...props }) {
  return label === null ? (
    <IconComponent aria-hidden="true" size={size} {...props} />
  ) : (
    <IconComponent aria-label={label} role="img" size={size} {...props} />
  );
}

export function Panel({
  as: Element = "section",
  variant = "default",
  className = "",
  children,
  ...props
}) {
  return (
    <Element className={`panel panel-${variant} ${className}`.trim()} {...props}>
      {children}
    </Element>
  );
}

export function Button({
  as: Element = "button",
  intent = "primary",
  className = "",
  children,
  type,
  ...props
}) {
  return (
    <Element
      className={`button button-${intent} ${className}`.trim()}
      type={Element === "button" ? (type ?? "button") : type}
      {...props}
    >
      {children}
    </Element>
  );
}

export function Explanation({ id = null, summary, children }) {
  const generatedId = useId();
  const explanationId = id ?? `explanation-${generatedId}`;
  const summaryId = `${explanationId}-summary`;
  const contentId = `${explanationId}-content`;

  return (
    <details className="explanation" id={explanationId}>
      <summary id={summaryId} aria-controls={contentId}>
        {summary}
      </summary>
      <div className="explanation-content" id={contentId}>
        {children}
      </div>
    </details>
  );
}

export function StatCard({ label, value, trend = null, tone = "neutral" }) {
  return (
    <Panel className={`stat-card stat-card-${tone}`}>
      <p className="stat-card-label">{label}</p>
      <p className="stat-card-value">{value}</p>
      {trend === null ? null : <p className="stat-card-trend">{trend}</p>}
    </Panel>
  );
}

export function StatusPill({ tone = "neutral", children }) {
  return (
    <span className={`status-pill status-pill-${tone}`}>
      <span className="status-pill-glyph" aria-hidden="true">
        {statusGlyphs[tone] ?? "?"}
      </span>
      <span>{children}</span>
    </span>
  );
}

export function Tabs({ label, tabs, activeId, onChange }) {
  function handleKeyDown(event, currentIndex) {
    const nextIndex = nextTabIndex(event.key, currentIndex, tabs.length);
    if (nextIndex === null) return;
    event.preventDefault();
    onChange(tabs[nextIndex].id);
    const tabElements = event.currentTarget.parentElement?.querySelectorAll('[role="tab"]');
    tabElements?.[nextIndex]?.focus();
  }

  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map((tab, index) => (
        <button
          className="tab"
          type="button"
          role="tab"
          aria-selected={tab.id === activeId}
          aria-controls={`${tab.id}-panel`}
          id={`${tab.id}-tab`}
          tabIndex={tab.id === activeId ? 0 : -1}
          key={tab.id}
          onClick={() => onChange(tab.id)}
          onKeyDown={(event) => handleKeyDown(event, index)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

export function TabPanel({ id, activeId, children }) {
  return (
    <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-tab`} hidden={id !== activeId}>
      {children}
    </div>
  );
}

export function nextTabIndex(key, currentIndex, length) {
  if (key === "Home") return 0;
  if (key === "End") return length - 1;
  if (key === "ArrowRight") return (currentIndex + 1) % length;
  if (key === "ArrowLeft") return (currentIndex - 1 + length) % length;
  return null;
}

export function Stepper({ steps }) {
  return (
    <ol className="stepper">
      {steps.map((step, index) => (
        <li key={step.title}>
          <span className="stepper-number" aria-hidden="true">
            {index + 1}
          </span>
          <div>
            <strong>{step.title}</strong>
            <p>{step.description}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}

export function EmptyState({ title, children, action = null }) {
  return (
    <div className="empty-state">
      <CircleHelp aria-hidden="true" size={28} />
      <h2>{title}</h2>
      <div>{children}</div>
      {action}
    </div>
  );
}

export function ErrorState({ title, children, action = null }) {
  return (
    <div className="error-state" role="alert">
      <AlertTriangle aria-hidden="true" size={28} />
      <h2>{title}</h2>
      <div>{children}</div>
      {action}
    </div>
  );
}

export function Skeleton({ shape = "block", count = 1, label = "Loading content" }) {
  return (
    <div className="skeleton-group" role="status" aria-label={label}>
      {Array.from({ length: count }, (_, index) => (
        <span className={`skeleton skeleton-${shape}`} aria-hidden="true" key={index} />
      ))}
    </div>
  );
}

export function LoadingState({ shape = "panel", count = 1, label = "Loading content" }) {
  return (
    <Panel className="loading-state" aria-busy="true">
      <Skeleton shape={shape} count={count} label={label} />
    </Panel>
  );
}

export function RouteLoadingState({ label = "Loading this view" }) {
  return (
    <section className="route-loading-state" aria-live="polite">
      <LoadingState shape="panel" count={1} label={label} />
      <p>The authenticated view is loading.</p>
    </section>
  );
}

export function TextField({ label, id, name, hint = null, ...props }) {
  const controlId = id ?? name;
  return (
    <label className="field" htmlFor={controlId}>
      <span>{label}</span>
      <input id={controlId} name={name} {...props} />
      {hint === null ? null : <small>{hint}</small>}
    </label>
  );
}

export function Select({ label, id, name, hint = null, children, ...props }) {
  const controlId = id ?? name;
  return (
    <label className="field" htmlFor={controlId}>
      <span>{label}</span>
      <select id={controlId} name={name} {...props}>
        {children}
      </select>
      {hint === null ? null : <small>{hint}</small>}
    </label>
  );
}

export function Toggle({ label, checked, onChange, disabled = false }) {
  return (
    <button
      className="toggle"
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="toggle-track" aria-hidden="true">
        <span />
      </span>
      <span>{label}</span>
    </button>
  );
}

export function Kbd({ children }) {
  return <kbd className="kbd">{children}</kbd>;
}

export function Avatar({ name }) {
  const initials = name
    .split(/\s+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return (
    <span className="avatar" aria-label={name}>
      {initials}
    </span>
  );
}

export function InlineLoader({ label = "Working" }) {
  return <LoaderCircle className="inline-loader" aria-label={label} size={16} />;
}
