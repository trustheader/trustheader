import { describe, expect, it, vi } from 'vitest';

import {
  ExternalDependencyFailure,
  InternalFailure,
  MalformedInput,
} from '../../src/shared/errors';
import {
  correlationFromR2Key,
  createLogger,
  type LogFields,
  withIngestCorrelation,
} from '../../src/shared/logging';

describe('error taxonomy', () => {
  it('keeps expected input failures separate from internal and dependency failures', () => {
    expect(
      new MalformedInput('invalid payload', 'invalid-payload'),
    ).toMatchObject({
      kind: 'malformed-input',
      expected: true,
    });
    expect(
      new InternalFailure('broken invariant', 'broken-invariant'),
    ).toMatchObject({
      kind: 'internal-failure',
      expected: false,
    });
    expect(
      new ExternalDependencyFailure(
        'dependency unavailable',
        'dns',
        'unavailable',
      ),
    ).toMatchObject({
      kind: 'external-dependency-failure',
      dependency: 'dns',
      expected: true,
    });
  });
});

describe('structured logger', () => {
  it('emits only allowlisted structured fields', () => {
    const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logger = createLogger('ingest', sink);
    const unsafeFields = {
      outcome: 'unavailable',
      mailDisposition: 'reject',
      token: 'must-not-appear',
      recipient: 'person@example.invalid',
      body: 'full message body',
    } as LogFields;

    logger.info(
      'worker-unavailable',
      { correlationId: '01K2ABCDEF0123456789ABCDEF' },
      unsafeFields,
    );

    const output = String(sink.log.mock.calls[0]?.[0]);
    expect(JSON.parse(output)).toMatchObject({
      level: 'info',
      event: 'worker-unavailable',
      worker: 'ingest',
      correlationId: '01K2ABCDEF0123456789ABCDEF',
      outcome: 'unavailable',
      mailDisposition: 'reject',
    });
    expect(output).not.toContain('must-not-appear');
    expect(output).not.toContain('person@example.invalid');
    expect(output).not.toContain('full message body');
  });

  it('does not emit error messages', () => {
    const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logger = createLogger('processor', sink);
    const error = new InternalFailure(
      'token and recipient must remain private',
      'unexpected-state',
    );

    logger.error(
      'operation-failed',
      { correlationId: '01K2ABCDEF0123456789ABCDEF' },
      error,
    );

    const output = String(sink.error.mock.calls[0]?.[0]);
    expect(JSON.parse(output)).toMatchObject({
      errorKind: 'internal-failure',
      errorCode: 'unexpected-state',
    });
    expect(output).not.toContain(error.message);
  });

  it('replaces an unsafe caller-supplied correlation value', () => {
    const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logger = createLogger('app', sink);

    logger.info('request-received', { correlationId: 'bearer-secret' });

    const output = String(sink.log.mock.calls[0]?.[0]);
    const record = JSON.parse(output) as { correlationId: string };
    expect(record.correlationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(output).not.toContain('bearer-secret');
  });

  it('emits warning records through the warning sink', () => {
    const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logger = createLogger('processor', sink);

    logger.warn('operation-failed', {
      correlationId: '01K2ABCDEF0123456789ABCDEF',
    });

    expect(sink.warn).toHaveBeenCalledOnce();
    expect(sink.log).not.toHaveBeenCalled();
    expect(JSON.parse(String(sink.warn.mock.calls[0]?.[0]))).toMatchObject({
      level: 'warn',
      event: 'operation-failed',
    });
  });

  it('carries the archive ULID as the ingest-to-storage correlation identifier', () => {
    expect(
      correlationFromR2Key(
        'raw/dmarc-aggregate/2026-08-17/01K2ABCDEF0123456789ABCDEF.xml',
      ),
    ).toEqual({ correlationId: '01K2ABCDEF0123456789ABCDEF' });
  });

  it('threads the queue pointer correlation into a storage operation', () => {
    const storageWrite = vi.fn();

    withIngestCorrelation(
      {
        r2Key: 'raw/dmarc-aggregate/2026-08-17/01K2ABCDEF0123456789ABCDEF.xml',
      },
      storageWrite,
    );

    expect(storageWrite).toHaveBeenCalledWith({
      correlationId: '01K2ABCDEF0123456789ABCDEF',
    });
  });
});
