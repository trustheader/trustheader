export type TlsReportingRecordStatus =
  "published" | "missing" | "mismatch" | "malformed" | "unverifiable" | "unchecked";

export interface TlsReportingVerification {
  readonly kind: "tls-reporting";
  readonly required: false;
  readonly name: string;
  readonly expected: string;
  readonly expectedDestinations: readonly string[];
  readonly observed: readonly string[];
  readonly status: TlsReportingRecordStatus;
  readonly checkedAt: string | null;
  readonly detail: string;
}
