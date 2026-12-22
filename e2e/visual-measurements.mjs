/** @param {import("@playwright/test").Locator} locator */
export async function focusAppearance(locator) {
  return locator.evaluate((element) => {
    /** @param {Element} node */
    const effectiveBackground = (node) => {
      const canvas = globalThis.document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext("2d", { colorSpace: "srgb" });
      if (context === null) throw new Error("Canvas color measurement is unavailable.");
      /** @type {string[]} */
      const colors = [];
      /** @type {Element | null} */
      let current = node;
      while (current !== null) {
        colors.push(globalThis.getComputedStyle(current).backgroundColor);
        current = current.parentElement;
      }
      context.fillStyle = "white";
      context.fillRect(0, 0, 1, 1);
      for (const color of colors.reverse()) {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
      }
      const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
      return `rgb(${red}, ${green}, ${blue})`;
    };
    /** @param {string} value */
    const relativeLuminance = (value) => {
      const numbers = value.match(/-?[\d.]+/gu)?.map(Number) ?? [];
      if (value.startsWith("oklch(") || value.startsWith("oklab(")) {
        const [lightness = 0, chroma = 0, hue = 0] = numbers;
        const radians = (hue * Math.PI) / 180;
        const a = value.startsWith("oklab(") ? chroma : chroma * Math.cos(radians);
        const b = value.startsWith("oklab(") ? hue : chroma * Math.sin(radians);
        const l0 = lightness + 0.3963377774 * a + 0.2158037573 * b;
        const m0 = lightness - 0.1055613458 * a - 0.0638541728 * b;
        const s0 = lightness - 0.0894841775 * a - 1.291485548 * b;
        const [l, m, s] = [l0 ** 3, m0 ** 3, s0 ** 3];
        const rgb = [
          4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
          -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
          -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
        ].map((channel) => Math.max(0, Math.min(1, channel)));
        const [red = 0, green = 0, blue = 0] = rgb;
        return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      }
      const rgb = value.startsWith("color(srgb")
        ? numbers.slice(0, 3)
        : numbers.slice(0, 3).map((channel) => channel / 255);
      const weights = [0.2126, 0.7152, 0.0722];
      return rgb
        .map((channel) =>
          channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
        )
        .reduce((total, channel, index) => total + (weights[index] ?? 0) * channel, 0);
    };
    /**
     * @param {string} foreground
     * @param {string} background
     */
    const contrastRatio = (foreground, background) => {
      const first = relativeLuminance(foreground);
      const second = relativeLuminance(background);
      return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
    };
    const style = globalThis.getComputedStyle(element);
    const background = effectiveBackground(
      Number.parseFloat(style.outlineOffset) > 0 ? (element.parentElement ?? element) : element,
    );
    return {
      contrast: contrastRatio(style.outlineColor, background),
      visible: style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0,
    };
  });
}

/**
 * @param {import("@playwright/test").Locator} locator
 * @param {string} [selector] Explicit additional text owners for a bounded state control.
 */
export async function textContrast(
  locator,
  selector = "h1, h2, h3, h4, h5, h6, p, label, th, td, dt, dd, summary, select, code, span, button, input, textarea, small, li",
) {
  return elementContrast(locator, selector, "color");
}

/** @param {import("@playwright/test").Locator} locator */
export async function graphicalContrast(locator) {
  return elementContrast(locator, "svg path, svg rect, svg circle, svg polygon", "fill");
}

/** @param {import("@playwright/test").Locator} locator */
export async function svgTextContrast(locator) {
  return elementContrast(locator, "svg text", "fill");
}

/**
 * Text of an inactive control is left out: WCAG 2.2 success criterion 1.4.3 gives "text or images of
 * text that are part of an inactive user interface component" no contrast requirement.
 *
 * Reuses the corrected Wave45 colour/compositing instrument for opaque SVG fills.
 * Pattern and transparent fills are outside this measurement and remain separate checks.
 * @param {import("@playwright/test").Locator} locator
 * @param {string} selector
 * @param {"color" | "fill"} property
 */
async function elementContrast(locator, selector, property) {
  return locator.locator(selector).evaluateAll((nodes, property) => {
    /** @param {Element} node */
    const effectiveBackground = (node) => {
      const canvas = globalThis.document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext("2d", { colorSpace: "srgb" });
      if (context === null) throw new Error("Canvas color measurement is unavailable.");
      /** @type {string[]} */
      const colors = [];
      /** @type {Element | null} */
      let current = node;
      while (current !== null) {
        colors.push(globalThis.getComputedStyle(current).backgroundColor);
        current = current.parentElement;
      }
      context.fillStyle = "white";
      context.fillRect(0, 0, 1, 1);
      for (const color of colors.reverse()) {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
      }
      const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
      return `rgb(${red}, ${green}, ${blue})`;
    };
    /** @param {string} value */
    const relativeLuminance = (value) => {
      const numbers = value.match(/-?[\d.]+/gu)?.map(Number) ?? [];
      if (value.startsWith("oklch(") || value.startsWith("oklab(")) {
        const [lightness = 0, chroma = 0, hue = 0] = numbers;
        const radians = (hue * Math.PI) / 180;
        const a = value.startsWith("oklab(") ? chroma : chroma * Math.cos(radians);
        const b = value.startsWith("oklab(") ? hue : chroma * Math.sin(radians);
        const l0 = lightness + 0.3963377774 * a + 0.2158037573 * b;
        const m0 = lightness - 0.1055613458 * a - 0.0638541728 * b;
        const s0 = lightness - 0.0894841775 * a - 1.291485548 * b;
        const [l, m, s] = [l0 ** 3, m0 ** 3, s0 ** 3];
        const rgb = [
          4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
          -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
          -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
        ].map((channel) => Math.max(0, Math.min(1, channel)));
        const [red = 0, green = 0, blue = 0] = rgb;
        return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      }
      const rgb = value.startsWith("color(srgb")
        ? numbers.slice(0, 3)
        : numbers.slice(0, 3).map((channel) => channel / 255);
      const weights = [0.2126, 0.7152, 0.0722];
      return rgb
        .map((channel) =>
          channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
        )
        .reduce((total, channel, index) => total + (weights[index] ?? 0) * channel, 0);
    };
    /**
     * @param {string} foreground
     * @param {string} background
     */
    const contrastRatio = (foreground, background) => {
      const first = relativeLuminance(foreground);
      const second = relativeLuminance(background);
      return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
    };
    /** @param {Element} node */
    const effectiveFillOpacity = (node) => {
      let opacity = Number.parseFloat(globalThis.getComputedStyle(node).fillOpacity);
      /** @type {Element | null} */
      let current = node;
      while (current !== null && opacity > 0) {
        const ancestorOpacity = Number.parseFloat(globalThis.getComputedStyle(current).opacity);
        if (!Number.isFinite(ancestorOpacity)) return 0;
        opacity *= ancestorOpacity;
        current = current.parentElement;
      }
      return opacity;
    };
    return nodes
      .filter((node) => {
        const bounds = node.getBoundingClientRect();
        const paint = globalThis.getComputedStyle(node)[property];
        if (property === "color" && node.closest(':disabled, [aria-disabled="true"]') !== null) {
          return false;
        }
        return (
          (property === "fill" ||
            (node instanceof globalThis.HTMLInputElement ||
            node instanceof globalThis.HTMLTextAreaElement
              ? node.value
              : node.textContent
            )?.trim()) &&
          bounds.width > 0 &&
          bounds.height > 0 &&
          paint !== "none" &&
          !paint.startsWith("url(") &&
          (property !== "fill" || effectiveFillOpacity(node) > 0)
        );
      })
      .map((node) => ({
        tag: node.tagName,
        classes: node.getAttribute("class"),
        foreground: globalThis.getComputedStyle(node)[property],
        background: effectiveBackground(node),
        ratio: contrastRatio(
          globalThis.getComputedStyle(node)[property],
          effectiveBackground(node),
        ),
      }));
  }, property);
}
