export interface Wave16CorpusOptions {
  readonly out: string;
  readonly runId: string;
  readonly productionVolume: number;
  readonly multiplier: number;
  readonly maxDecompressedBytes: number;
  readonly largeTargetBytes: number;
  readonly now?: Date;
}

export interface Wave16CorpusManifest {
  readonly schema: "wave16-isolated-load-manifest-v1";
  readonly runId: string;
  readonly marker: "wave16";
  readonly productionVolume: number;
  readonly multiplier: number;
  readonly statedLoadReports: number;
  readonly expectedUniqueReports: number;
  readonly expectedQueuePublishes: number;
  readonly large: {
    readonly decompressedBytes: number;
    readonly maxDecompressedBytes: number;
  };
  readonly entries: readonly [
    {
      readonly key: string;
      readonly reportId: string;
      readonly filename: string;
      readonly message: Readonly<Record<string, unknown>>;
    },
    ...{
      readonly key: string;
      readonly reportId: string;
      readonly filename: string;
      readonly message: Readonly<Record<string, unknown>>;
    }[],
  ];
}

export function generateCorpus(options: Wave16CorpusOptions): Promise<Wave16CorpusManifest>;
