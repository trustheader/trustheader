import type { AlertSeverity } from '../../shared/types';

export function notificationTitle(eventType: string): string {
  const words = eventType
    .trim()
    .replace(/[_-]+/gu, ' ')
    .split(/\s+/u)
    .filter((word) => word !== '')
    .map((word) => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`);
  return boundedText(words.join(' ') || 'Alert', 120);
}

export function severityLabel(severity: AlertSeverity): string {
  return severity === 'critical'
    ? 'Critical'
    : severity === 'warn'
      ? 'Warning'
      : 'Informational';
}

export function domainLabel(policyDomain: string | null): string {
  return boundedText(policyDomain ?? 'All monitored domains', 253);
}

export function boundedText(value: string, maxLength: number): string {
  const normalized = value.trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function escapeSlackText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function digestSummary(count: number): string {
  return count === 1
    ? '1 alert in this period'
    : `${String(count)} alerts in this period`;
}
