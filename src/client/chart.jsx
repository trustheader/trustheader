import { BarChart, LineChart } from "echarts/charts";
import {
  AriaComponent,
  DatasetComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from "echarts/components";
import * as echarts from "echarts/core";
import { LabelLayout } from "echarts/features";
import { SVGRenderer } from "echarts/renderers";
import { useEffect, useRef } from "react";
import { chartPaletteForTheme } from "./chart-palette.js";

echarts.use([
  BarChart,
  LineChart,
  AriaComponent,
  DatasetComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  LabelLayout,
  SVGRenderer,
]);

export function echartsTheme(element, palette = "identity") {
  const styles = globalThis.getComputedStyle(element);
  const theme = element.closest("[data-theme]")?.getAttribute("data-theme");
  return {
    color:
      palette === "accent"
        ? [styles.getPropertyValue("--color-bg-accent").trim()]
        : palette === "outcome"
          ? [
              "--color-status-ok",
              "--color-status-warn",
              "--color-bg-accent",
              "--color-status-fail",
              "--color-fg-muted",
            ].map((token) => styles.getPropertyValue(token).trim())
          : Object.values(chartPaletteForTheme(theme)),
    backgroundColor: "transparent",
    textStyle: {
      color: styles.getPropertyValue("--color-fg-default").trim(),
      fontFamily: styles.getPropertyValue("--font-family-sans").trim(),
    },
    legend: {
      textStyle: { color: styles.getPropertyValue("--color-fg-default").trim() },
    },
    tooltip: {
      backgroundColor: styles.getPropertyValue("--color-bg-surface").trim(),
      borderColor: styles.getPropertyValue("--color-border-default").trim(),
      textStyle: { color: styles.getPropertyValue("--color-fg-default").trim() },
    },
    bar: {
      label: { color: styles.getPropertyValue("--color-fg-default").trim() },
    },
    line: {
      itemStyle: { borderWidth: 2 },
      lineStyle: { width: 2 },
      symbolSize: 5,
    },
    categoryAxis: {
      axisLine: {
        lineStyle: { color: styles.getPropertyValue("--color-border-default").trim() },
      },
      axisLabel: { color: styles.getPropertyValue("--color-fg-muted").trim() },
    },
    valueAxis: {
      splitLine: {
        lineStyle: { color: styles.getPropertyValue("--color-border-default").trim() },
      },
      axisLabel: { color: styles.getPropertyValue("--color-fg-muted").trim() },
    },
  };
}

export function Chart({ option, label, className = "", palette = "identity" }) {
  const container = useRef(null);

  useEffect(() => {
    if (container.current === null) return undefined;
    const chart = echarts.init(container.current, echartsTheme(container.current, palette), {
      renderer: "svg",
    });
    chart.setOption({ ...option, aria: { ...option.aria, enabled: true, description: label } });
    const observer = new globalThis.ResizeObserver(() => chart.resize());
    observer.observe(container.current);
    return () => {
      observer.disconnect();
      chart.dispose();
    };
  }, [label, option, palette]);

  return (
    <div className={`chart ${className}`.trim()} ref={container} role="img" aria-label={label} />
  );
}
