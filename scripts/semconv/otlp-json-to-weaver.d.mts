export interface WeaverAttributeSample {
  readonly name: string;
  readonly value: unknown;
}

export interface WeaverSample {
  readonly resource?: { readonly attributes: readonly WeaverAttributeSample[] };
  readonly span?: {
    readonly name: string;
    readonly kind: string;
    readonly status: { readonly code: string; readonly message: string } | null;
    readonly attributes: readonly WeaverAttributeSample[];
  };
  readonly metric?: {
    readonly name: string;
    readonly instrument: string;
    readonly unit: string;
    readonly data_points: readonly Record<string, unknown>[];
  };
  readonly log?: {
    readonly event_name: string;
    readonly severity_number: number | null;
    readonly severity_text: string | null;
    readonly body: unknown;
    readonly attributes: readonly WeaverAttributeSample[];
  };
}

export interface WeaverLiveCheckReport {
  readonly statistics: {
    readonly total_entities: number;
    readonly advice_level_counts?: Readonly<Record<string, number>>;
    readonly advice_type_counts?: Readonly<Record<string, number>>;
    readonly seen_registry_attributes: Readonly<Record<string, number>>;
    readonly seen_non_registry_attributes: Readonly<Record<string, number>>;
    readonly seen_registry_metrics: Readonly<Record<string, number>>;
    readonly seen_non_registry_metrics: Readonly<Record<string, number>>;
  };
}

export function pinnedWeaverImage(repoRoot: string): string;
export function otlpJsonToWeaverSamples(payloads: readonly unknown[]): WeaverSample[];
export function ingestSpanToWeaverSample(span: {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}): WeaverSample;
export function ingestMetricToWeaverSample(record: {
  readonly metric_name: string;
  readonly metric_type: string;
  readonly unit: string;
  readonly value: number;
  readonly worker: string;
  readonly stage: string;
  readonly outcome: string;
  readonly report_type: string;
  readonly reporter_key?: string;
  readonly domain_key?: string;
}): WeaverSample;
export function runWeaverLiveCheck(
  samples: readonly WeaverSample[],
  options: { readonly repoRoot: string; readonly image?: string },
): {
  readonly exitCode: number;
  readonly report: WeaverLiveCheckReport | null;
  readonly stderr: string;
};
