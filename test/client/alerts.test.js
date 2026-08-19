import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { AlertsDashboard, buildRulePatch } from '../../src/client/alerts.jsx';

describe('alerts dashboard', () => {
  it('builds only frozen mutable rule fields', () => {
    expect(
      buildRulePatch({
        enabled: true,
        severity: 'warn',
        delivery: 'digest',
        scope: 'all',
        channelIds: ['primary'],
        threshold: '5',
        parameters: { consecutiveRuns: 2 },
      }),
    ).toEqual({
      enabled: true,
      severity: 'warn',
      delivery: 'digest',
      scope: 'all',
      channelIds: ['primary'],
      threshold: 5,
      parameters: { consecutiveRuns: 2 },
    });
  });

  it('shows rules, redacted channels, attempts, terminal failures, and digests', () => {
    const markup = renderToStaticMarkup(
      createElement(AlertsDashboard, {
        rules: [
          {
            ruleId: 7,
            ruleType: 'assessment-regression',
            enabled: true,
            severity: 'warn',
            config: {
              configVersion: 1,
              delivery: 'digest',
              scope: 'all',
              channelIds: ['primary'],
              threshold: 5,
              evaluationIntervalSeconds: 3600,
              dedupeWindowSeconds: 3600,
              suppressions: [],
              parameters: {},
            },
          },
        ],
        channels: [
          {
            channelId: 'primary',
            kind: 'webhook',
            enabled: true,
            targetPreview: 'https://hooks.example.invalid/••••••••',
            createdAt: '2026-08-19T12:00:00.000Z',
            lastAttemptAt: null,
            lastOutcome: null,
          },
        ],
        events: [
          {
            eventId: 12,
            ruleId: 7,
            ruleType: 'assessment-regression',
            eventKey: 'stable-key',
            policyDomain: 'example.invalid',
            eventType: 'regression',
            severity: 'warn',
            detail: 'Score declined.',
            createdAt: '2026-08-19T12:01:00.000Z',
            deliveryState: 'failed',
            attempts: [
              {
                attemptId: 'attempt-1',
                eventId: 12,
                digestId: null,
                channelId: 'primary',
                attemptNumber: 3,
                at: '2026-08-19T12:02:00.000Z',
                outcome: 'permanent-failure',
                statusCode: 400,
                detail: 'Destination rejected the request.',
              },
            ],
          },
        ],
        digests: [
          {
            digestId: 'digest-1',
            periodStart: '2026-08-18T00:00:00.000Z',
            periodEnd: '2026-08-19T00:00:00.000Z',
            eventIds: [12],
            state: 'failed',
            attempts: [],
          },
        ],
        onSaveRule: () => {},
        onAddChannel: () => {},
        onTestChannel: () => {},
        onRemoveChannel: () => {},
      }),
    );

    expect(markup).toContain('Alert rules');
    expect(markup).toContain('assessment-regression');
    expect(markup).toContain('https://hooks.example.invalid/••••••••');
    expect(markup).toContain('Test');
    expect(markup).toContain('Remove');
    expect(markup).toContain('Score declined.');
    expect(markup).toContain('permanent-failure');
    expect(markup).toContain('400');
    expect(markup).toContain('digest-1');
    expect(markup).toContain('failed');
  });
});
