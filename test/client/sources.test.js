import { describe, expect, it, vi } from 'vitest';

import {
  fetchSourceDecisionHistory,
  updateSourceDecision,
  updateSourceDecisions,
} from '../../src/client/sources.jsx';

describe('source decision client', () => {
  it('patches one encoded source without detaching the request function', async () => {
    const request = vi.fn().mockResolvedValue(response({ source: decision() }));

    await expect(
      updateSourceDecision('2001:db8::1', { decision: 'approved' }, request),
    ).resolves.toEqual(decision());
    expect(request).toHaveBeenCalledWith('/api/v1/sources/2001%3Adb8%3A%3A1', {
      method: 'PATCH',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ decision: 'approved' }),
    });
  });

  it('posts an explicit bounded bulk mutation shape', async () => {
    const request = vi
      .fn()
      .mockResolvedValue(response({ applied: [decision()], rejected: [] }));

    const result = await updateSourceDecisions(
      ['192.0.2.1'],
      { decision: 'third-party', tags: ['transactional'] },
      request,
    );

    expect(result).toEqual({ applied: [decision()], rejected: [] });
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({
      sourceIps: ['192.0.2.1'],
      decision: 'third-party',
      tags: ['transactional'],
    });
  });

  it('loads newest decision history through default GET semantics', async () => {
    const history = [{ at: '2026-08-19T12:00:00.000Z' }];
    const request = vi.fn().mockResolvedValue(response({ history }));

    await expect(
      fetchSourceDecisionHistory('192.0.2.1', 50, request),
    ).resolves.toEqual(history);
    expect(request.mock.calls[0][0]).toBe(
      '/api/v1/sources/192.0.2.1/history?limit=50',
    );
    expect(request.mock.calls[0][1]).toEqual({
      method: 'GET',
      headers: { accept: 'application/json' },
    });
  });
});

function response(data) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({ status: 'ok', data }),
  };
}

function decision() {
  return {
    sourceIp: '192.0.2.1',
    decision: 'approved',
    tags: [],
    note: null,
    mutedUntil: null,
    forwardingVerdict: null,
    decidedAt: '2026-08-19T12:00:00.000Z',
    decidedBy: 'service-token:test-client',
  };
}
