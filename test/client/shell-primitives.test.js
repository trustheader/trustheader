import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Callout, calloutClass, FieldError } from "../../src/client/shell-primitives.jsx";

const callout = (props = {}, ...children) =>
  renderToStaticMarkup(createElement(Callout, props, ...children));

describe("calloutClass", () => {
  /**
   * Every distinct class string the console had written out by hand, against the options that
   * reproduce it. This is what makes the sweep safe: no deployed browser evidence covers the
   * change, so the proof that rendering did not move has to be here.
   *
   * The one deliberate normalisation is `border-border-strong` to `border-strong`. They are the
   * same colour - the theme sets `--color-strong: var(--color-border-strong)` - and the console
   * console used the first spelling at 36 sites against 10.
   */
  const shapes = [
    [{}, "border-l-2 border-strong bg-surface px-6 py-4"],
    [{ tone: "warn" }, "border-l-2 border-warn bg-surface px-6 py-4"],
    [{ tone: "fail" }, "border-l-2 border-fail bg-surface px-6 py-4"],
    [
      { className: "text-sm text-ink-soft" },
      "border-l-2 border-strong bg-surface px-6 py-4 text-sm text-ink-soft",
    ],
    [
      { tone: "fail", className: "text-sm text-ink-soft" },
      "border-l-2 border-fail bg-surface px-6 py-4 text-sm text-ink-soft",
    ],
    [
      { tone: "warn", className: "text-sm text-ink-soft" },
      "border-l-2 border-warn bg-surface px-6 py-4 text-sm text-ink-soft",
    ],
    [
      { surface: "canvas", density: "compact", className: "text-sm text-ink-soft" },
      "border-l-2 border-strong bg-canvas px-4 py-3 text-sm text-ink-soft",
    ],
    [
      { tone: "warn", surface: "raised", density: "compact" },
      "border-l-2 border-warn bg-raised px-4 py-3",
    ],
    [
      { surface: "none", density: "tight", className: "text-sm text-ink-soft" },
      "border-l-2 border-strong px-4 py-2 text-sm text-ink-soft",
    ],
    [
      { tone: "ok", surface: "none", density: "tight", className: "text-sm text-ink-soft" },
      "border-l-2 border-ok px-4 py-2 text-sm text-ink-soft",
    ],
    [{ surface: "none" }, "border-l-2 border-strong px-6 py-4"],
    [
      { tone: "fail", surface: "none", density: "compact", className: "grid gap-3" },
      "border-l-2 border-fail px-4 py-3 grid gap-3",
    ],
    [
      { surface: "none", density: "none", className: "py-2 pl-4" },
      "border-l-2 border-strong py-2 pl-4",
    ],
  ];

  it.each(shapes)("reproduces %j", (options, expected) => {
    expect(calloutClass(options)).toBe(expected);
  });

  it("defaults to the dominant shape when called with nothing", () => {
    expect(calloutClass()).toBe("border-l-2 border-strong bg-surface px-6 py-4");
  });
});

describe("Callout", () => {
  it("emits the dominant inline shape byte for byte", () => {
    // The shape that dominated the 73 converted sites. Pinned so the sweep provably changed no
    // rendering, which matters because no deployed browser evidence covers this change yet.
    expect(callout({}, "body")).toBe(
      '<div class="border-l-2 border-strong bg-surface px-6 py-4">body</div>',
    );
  });

  it("maps each tone to its token", () => {
    const toneOf = (tone) => callout({ tone }).match(/border-l-2 (border-[a-z-]+)/u)[1];
    expect(toneOf("neutral")).toBe("border-strong");
    expect(toneOf("warn")).toBe("border-warn");
    expect(toneOf("fail")).toBe("border-fail");
    expect(toneOf("ok")).toBe("border-ok");
  });

  it("carries density and surface independently", () => {
    expect(callout({ density: "compact", surface: "canvas" })).toBe(
      '<div class="border-l-2 border-strong bg-canvas px-4 py-3"></div>',
    );
    expect(callout({ density: "tight", surface: "none" })).toBe(
      '<div class="border-l-2 border-strong px-4 py-2"></div>',
    );
  });

  it("renders the requested element and passes attributes through", () => {
    const markup = callout({
      as: "section",
      role: "status",
      "aria-label": "Policy state",
      "data-screen": "x",
    });
    expect(markup).toContain("<section");
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-label="Policy state"');
    expect(markup).toContain('data-screen="x"');
  });

  it("appends caller layout classes after its own", () => {
    // Callers still own layout and spacing: `flex gap-3`, `mt-4`, `grid grid-cols-[auto_1fr]`.
    expect(callout({ className: "flex gap-3" })).toBe(
      '<div class="border-l-2 border-strong bg-surface px-6 py-4 flex gap-3"></div>',
    );
  });

  it("omits the background rather than emitting a doubled space", () => {
    expect(callout({ surface: "none" })).not.toContain("  ");
  });
});

describe("FieldError", () => {
  it("emits the inline form-error shape with an alert role", () => {
    expect(renderToStaticMarkup(createElement(FieldError, {}, "Domain is required"))).toBe(
      '<p class="border-l-2 border-fail px-3 text-fail" role="alert">Domain is required</p>',
    );
  });
});
