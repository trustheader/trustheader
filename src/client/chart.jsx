import { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import { LineChart } from 'echarts/charts';
import {
  AriaComponent,
  DatasetComponent,
  GridComponent,
  TooltipComponent,
} from 'echarts/components';
import { LabelLayout } from 'echarts/features';
import { SVGRenderer } from 'echarts/renderers';

echarts.use([
  LineChart,
  AriaComponent,
  DatasetComponent,
  GridComponent,
  TooltipComponent,
  LabelLayout,
  SVGRenderer,
]);

export function echartsTheme(element) {
  const styles = globalThis.getComputedStyle(element);
  return {
    color: [1, 2, 3, 4, 5, 6].map((number) =>
      styles.getPropertyValue(`--color-chart-${number}`).trim(),
    ),
    backgroundColor: 'transparent',
    textStyle: {
      color: styles.getPropertyValue('--color-ink-light').trim(),
      fontFamily: styles.getPropertyValue('--font-sans').trim(),
    },
    line: {
      itemStyle: { borderWidth: 2 },
      lineStyle: { width: 2 },
      symbolSize: 5,
    },
    categoryAxis: {
      axisLine: {
        lineStyle: { color: styles.getPropertyValue('--color-border').trim() },
      },
      axisLabel: { color: styles.getPropertyValue('--color-muted').trim() },
    },
    valueAxis: {
      splitLine: {
        lineStyle: { color: styles.getPropertyValue('--color-border').trim() },
      },
      axisLabel: { color: styles.getPropertyValue('--color-muted').trim() },
    },
  };
}

export function Chart({ option, label, className = '' }) {
  const container = useRef(null);

  useEffect(() => {
    if (container.current === null) return undefined;
    const chart = echarts.init(
      container.current,
      echartsTheme(container.current),
      { renderer: 'svg' },
    );
    chart.setOption({ aria: { enabled: true, description: label }, ...option });
    const observer = new globalThis.ResizeObserver(() => chart.resize());
    observer.observe(container.current);
    return () => {
      observer.disconnect();
      chart.dispose();
    };
  }, [label, option]);

  return (
    <div
      className={`chart ${className}`.trim()}
      ref={container}
      role="img"
      aria-label={label}
    />
  );
}
