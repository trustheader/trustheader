/** @param {import("@playwright/test").Locator} locator */
export async function focusAppearance(locator) {
  return locator.evaluate((element) => {
    /** @param {Element} node */
    const effectiveBackground = (node) => {
      /** @type {Element | null} */
      let current = node;
      while (current !== null) {
        const color = globalThis.getComputedStyle(current).backgroundColor;
        if (
          color !== "transparent" &&
          !/^rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/u.test(color) &&
          !/\/\s*0(?:\.0+)?%?\s*\)$/u.test(color)
        )
          return color;
        current = current.parentElement;
      }
      return "rgb(255, 255, 255)";
    };
    /** @param {string} value */
    const relativeLuminance = (value) => {
      const numbers = value.match(/-?[\d.]+/gu)?.map(Number) ?? [];
      if (value.startsWith("oklch(")) {
        const [lightness = 0, chroma = 0, hue = 0] = numbers;
        const radians = (hue * Math.PI) / 180;
        const a = chroma * Math.cos(radians);
        const b = chroma * Math.sin(radians);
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

/** @param {import("@playwright/test").Locator} locator */
export async function textContrast(locator) {
  return locator
    .locator("h1, h2, p, label, th, td, dt, dd, summary, select, code, span")
    .evaluateAll((nodes) => {
      /** @param {Element} node */
      const effectiveBackground = (node) => {
        /** @type {Element | null} */
        let current = node;
        while (current !== null) {
          const color = globalThis.getComputedStyle(current).backgroundColor;
          if (
            color !== "transparent" &&
            !/^rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/u.test(color) &&
            !/\/\s*0(?:\.0+)?%?\s*\)$/u.test(color)
          )
            return color;
          current = current.parentElement;
        }
        return "rgb(255, 255, 255)";
      };
      /** @param {string} value */
      const relativeLuminance = (value) => {
        const numbers = value.match(/-?[\d.]+/gu)?.map(Number) ?? [];
        if (value.startsWith("oklch(")) {
          const [lightness = 0, chroma = 0, hue = 0] = numbers;
          const radians = (hue * Math.PI) / 180;
          const a = chroma * Math.cos(radians);
          const b = chroma * Math.sin(radians);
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
      return nodes
        .filter((node) => {
          const bounds = node.getBoundingClientRect();
          return node.textContent?.trim() && bounds.width > 0 && bounds.height > 0;
        })
        .map((node) => ({
          tag: node.tagName,
          classes: node.getAttribute("class"),
          foreground: globalThis.getComputedStyle(node).color,
          background: effectiveBackground(node),
          ratio: contrastRatio(globalThis.getComputedStyle(node).color, effectiveBackground(node)),
        }));
    });
}
