import {
  type ErrorKind,
  type ExternalDependency,
  isApplicationError,
} from './errors';
import type { IngestMessage, ReportType } from './types';

export type WorkerName = 'ingest' | 'processor' | 'app' | 'public';
export type LogLevel = 'info' | 'warn' | 'error';
export type LogEvent =
  | 'worker-unavailable'
  | 'request-received'
  | 'request-rejected'
  | 'archive-written'
  | 'queue-enqueued'
  | 'queue-message-received'
  | 'storage-write-complete'
  | 'operation-failed';

export interface OperationContext {
  correlationId: string;
}

export interface LogFields {
  reportType?: ReportType;
  outcome?: 'accepted' | 'rejected' | 'stored' | 'duplicate' | 'unavailable';
  mailDisposition?: 'reject' | 'drop' | 'forward';
  httpStatus?: number;
  itemCount?: number;
  dependency?: ExternalDependency;
}

export interface LogSink {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

interface ErrorFields {
  errorKind: ErrorKind;
  errorCode: string;
  expected: boolean;
}

interface LogRecord extends LogFields, Partial<ErrorFields> {
  timestamp: string;
  level: LogLevel;
  event: LogEvent;
  worker: WorkerName;
  correlationId: string;
}

const ulidPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function safeCorrelationId(value: string): string {
  return ulidPattern.test(value) || uuidPattern.test(value)
    ? value
    : crypto.randomUUID();
}

export function createOperationContext(candidate?: string): OperationContext {
  return {
    correlationId:
      candidate === undefined
        ? crypto.randomUUID()
        : safeCorrelationId(candidate),
  };
}

export function correlationFromR2Key(r2Key: string): OperationContext {
  const filename = r2Key.split('/').at(-1) ?? '';
  const candidate = filename.split('.', 1)[0] ?? '';
  return {
    correlationId: ulidPattern.test(candidate)
      ? candidate
      : crypto.randomUUID(),
  };
}

export function withIngestCorrelation<T>(
  message: Pick<IngestMessage, 'r2Key'>,
  operation: (context: OperationContext) => T,
): T {
  return operation(correlationFromR2Key(message.r2Key));
}

function safeFields(fields: LogFields): LogFields {
  return {
    ...(fields.reportType === undefined
      ? {}
      : { reportType: fields.reportType }),
    ...(fields.outcome === undefined ? {} : { outcome: fields.outcome }),
    ...(fields.mailDisposition === undefined
      ? {}
      : { mailDisposition: fields.mailDisposition }),
    ...(fields.httpStatus === undefined
      ? {}
      : { httpStatus: fields.httpStatus }),
    ...(fields.itemCount === undefined ? {} : { itemCount: fields.itemCount }),
    ...(fields.dependency === undefined
      ? {}
      : { dependency: fields.dependency }),
  };
}

function safeErrorFields(error: unknown): ErrorFields {
  if (isApplicationError(error)) {
    return {
      errorKind: error.kind,
      errorCode: error.code,
      expected: error.expected,
    };
  }

  return {
    errorKind: 'internal-failure',
    errorCode: 'unclassified-error',
    expected: false,
  };
}

function serialize(
  worker: WorkerName,
  level: LogLevel,
  event: LogEvent,
  context: OperationContext,
  fields: LogFields,
  error?: unknown,
): string {
  const record: LogRecord = {
    timestamp: new Date().toISOString(),
    level,
    event,
    worker,
    correlationId: safeCorrelationId(context.correlationId),
    ...safeFields(fields),
    ...(error === undefined ? {} : safeErrorFields(error)),
  };

  return JSON.stringify(record);
}

export function createLogger(worker: WorkerName, sink: LogSink = console) {
  return {
    info(
      event: LogEvent,
      context: OperationContext,
      fields: LogFields = {},
    ): void {
      sink.log(serialize(worker, 'info', event, context, fields));
    },
    warn(
      event: LogEvent,
      context: OperationContext,
      fields: LogFields = {},
    ): void {
      sink.warn(serialize(worker, 'warn', event, context, fields));
    },
    error(
      event: LogEvent,
      context: OperationContext,
      error: unknown,
      fields: LogFields = {},
    ): void {
      sink.error(serialize(worker, 'error', event, context, fields, error));
    },
  };
}
