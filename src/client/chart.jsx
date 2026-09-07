import { LineChart } from "echarts/charts";
import {
  AriaComponent,
  DatasetComponent,
  GridComponent,
  TooltipComponent,
} from "echarts/components";
import * as echarts from "echarts/core";
import { LabelLayout } from "echarts/features";
import { SVGRenderer } from "echarts/renderers";
import { useEffect, useRef } from "react";
import { chartPaletteForTheme } from "./chart-palette.js";

echarts.use([
  LineChart,
  AriaComponent,
  DatasetComponent,
  GridComponent,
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
        : Object.values(chartPaletteForTheme(theme)),
    backgroundColor: "transparent",
    textStyle: {
      color: styles.getPropertyValue("--color-fg-default").trim(),
      fontFamily: styles.getPropertyValue("--font-family-sans").trim(),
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
    chart.setOption({ aria: { enabled: true, description: label }, ...option });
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
