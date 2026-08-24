import { correlationFromR2Key } from "../shared/logging";

export const TERMINAL_DLQ_FAILURE_EVENT = "dead-letter-recording-terminal-failure" as const;

export interface TerminalDeadLetterFailureSink {
  error(message: string): void;
}

/**
 * Emits the terminal signal outside D1 so the archive pointer survives the
 * same storage outage that prevented the dead-letter lifecycle write.
 */
export function emitTerminalDeadLetterFailure(
  input: { readonly r2Key: string; readonly deliveryAttempts: number },
  sink: TerminalDeadLetterFailureSink = console,
): void {
  sink.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      event: TERMINAL_DLQ_FAILURE_EVENT,
      worker: "processor",
      correlationId: correlationFromR2Key(input.r2Key).correlationId,
      archiveKey: input.r2Key,
      attempts: input.deliveryAttempts,
    }),
  );
}
