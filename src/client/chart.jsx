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
import { useEffect, useRef, useState } from "react";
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
  const theme =
    element.closest("[data-theme]")?.getAttribute("data-theme") ??
    globalThis.document?.documentElement?.getAttribute("data-theme");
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

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function readReducedMotion() {
  if (typeof globalThis.matchMedia !== "function") return false;
  return Boolean(globalThis.matchMedia(REDUCED_MOTION_QUERY)?.matches);
}

function buildChartOption(option, label, reducedMotion) {
  const aria = { ...option.aria, enabled: true, description: label };
  if (reducedMotion) {
    return {
      ...option,
      aria,
      animation: false,
      animationDuration: 0,
      animationDurationUpdate: 0,
    };
  }
  return {
    ...option,
    aria,
    animation: option.animation ?? true,
  };
}

export function Chart({ option, label, className = "", palette = "identity" }) {
  const container = useRef(null);
  const chartRef = useRef(null);
  const [reducedMotion, setReducedMotion] = useState(readReducedMotion);
  const latestOptionRef = useRef(option);
  latestOptionRef.current = option;
  const latestLabelRef = useRef(label);
  latestLabelRef.current = label;
  const latestReducedMotionRef = useRef(reducedMotion);
  latestReducedMotionRef.current = reducedMotion;
  const appliedRef = useRef({ chart: null, option: null, label: null, reducedMotion: null });

  useEffect(() => {
    if (typeof globalThis.matchMedia !== "function") return undefined;
    const mediaQueryList = globalThis.matchMedia(REDUCED_MOTION_QUERY);
    if (!mediaQueryList) return undefined;
    const onChange = (event) => {
      setReducedMotion(Boolean(event?.matches ?? mediaQueryList.matches));
    };
    setReducedMotion(Boolean(mediaQueryList.matches));
    if (typeof mediaQueryList.addEventListener === "function") {
      mediaQueryList.addEventListener("change", onChange);
      return () => mediaQueryList.removeEventListener("change", onChange);
    }
    if (typeof mediaQueryList.addListener === "function") {
      mediaQueryList.addListener(onChange);
      return () => mediaQueryList.removeListener(onChange);
    }
    return undefined;
  }, []);

  useEffect(() => {
    const element = container.current;
    if (element === null) return undefined;
    let chart = null;
    const initChart = () => {
      if (chart !== null) chart.dispose();
      chart = echarts.init(element, echartsTheme(element, palette), {
        renderer: "svg",
      });
      chartRef.current = chart;
      const nextOption = latestOptionRef.current;
      const nextLabel = latestLabelRef.current;
      const nextReducedMotion = latestReducedMotionRef.current;
      chart.setOption(buildChartOption(nextOption, nextLabel, nextReducedMotion), {
        notMerge: true,
      });
      appliedRef.current = {
        chart,
        option: nextOption,
        label: nextLabel,
        reducedMotion: nextReducedMotion,
      };
    };
    initChart();
    const resizeObserver = new globalThis.ResizeObserver(() => chart?.resize());
    resizeObserver.observe(element);
    let themeObserver = null;
    if (typeof globalThis.MutationObserver === "function") {
      themeObserver = new globalThis.MutationObserver(() => initChart());
      const targets = new Set(
        [globalThis.document?.documentElement, element.closest("[data-theme]")].filter(Boolean),
      );
      for (const target of targets) {
        themeObserver.observe(target, { attributes: true, attributeFilter: ["data-theme"] });
      }
    }
    return () => {
      resizeObserver.disconnect();
      themeObserver?.disconnect();
      chart?.dispose();
      if (chartRef.current === chart) {
        chartRef.current = null;
      }
    };
  }, [palette]);

  useEffect(() => {
    const chart = chartRef.current;
    if (chart === null) return;
    if (
      appliedRef.current.chart === chart &&
      appliedRef.current.option === option &&
      appliedRef.current.label === label &&
      appliedRef.current.reducedMotion === reducedMotion
    ) {
      return;
    }
    chart.setOption(buildChartOption(option, label, reducedMotion), { notMerge: true });
    appliedRef.current = { chart, option, label, reducedMotion };
  }, [label, option, reducedMotion]);

  return (
    <div className={`chart ${className}`.trim()} ref={container} role="img" aria-label={label} />
  );
}
