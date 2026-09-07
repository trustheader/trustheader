const CHART_PALETTE = Object.freeze({
  light: Object.freeze({
    series1: "oklch(0.360 0.075 201)",
    series2: "oklch(0.416 0.075 231)",
    series3: "oklch(0.472 0.075 261)",
    series4: "oklch(0.528 0.075 291)",
    series5: "oklch(0.584 0.075 321)",
    series6: "oklch(0.640 0.075 351)",
  }),
  dark: Object.freeze({
    series1: "oklch(0.580 0.075 201)",
    series2: "oklch(0.632 0.075 231)",
    series3: "oklch(0.684 0.075 261)",
    series4: "oklch(0.736 0.075 291)",
    series5: "oklch(0.788 0.075 321)",
    series6: "oklch(0.840 0.075 351)",
  }),
});

/** @param {string | null | undefined} theme */
export function chartPaletteForTheme(theme) {
  return theme === "dark" ? CHART_PALETTE.dark : CHART_PALETTE.light;
}
