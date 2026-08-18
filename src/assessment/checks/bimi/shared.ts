import type { DnsResponse } from '../../../shared/resolver';
import { decodeTxtPresentation } from '../txt';

export interface BimiAssertion {
  readonly raw: string;
  readonly location: URL | null;
  readonly evidence: URL | null;
  readonly declined: boolean;
}

export function parseBimiAssertion(record: string): BimiAssertion | null {
  if (!/^\s*v\s*=\s*BIMI1(?:\s*;|\s*$)/.test(record)) {
    return null;
  }

  const tags = tagValues(record);
  if (tags?.get('v') !== 'BIMI1' || !tags.has('l')) {
    return null;
  }

  const locationValue = tags.get('l') ?? '';
  const evidenceValue = tags.get('a') ?? '';
  const location = secureUrl(locationValue, true);
  const evidence = secureUrl(evidenceValue, false);
  if (
    (locationValue !== '' && location === null) ||
    (evidenceValue !== '' && evidence === null)
  ) {
    return null;
  }

  const localPartSelectors = tags.get('lps');
  if (
    localPartSelectors !== undefined &&
    localPartSelectors !== '' &&
    !localPartSelectors
      .split(',')
      .map((prefix) => prefix.trim())
      .every((prefix) => /^[A-Za-z0-9-]{1,63}$/.test(prefix))
  ) {
    return null;
  }

  const avatarPreference = tags.get('avp');
  if (
    avatarPreference !== undefined &&
    avatarPreference !== 'personal' &&
    avatarPreference !== 'brand'
  ) {
    return null;
  }

  return Object.freeze({
    raw: record,
    location,
    evidence,
    declined:
      tags.has('l') &&
      locationValue === '' &&
      tags.has('a') &&
      evidenceValue === '',
  });
}

export function txtRecords(response: DnsResponse): string[] {
  if (response.transport !== 'json' || response.message.Status !== 0) {
    return [];
  }

  return (response.message.Answer ?? [])
    .filter(({ type }) => type === 16)
    .map(({ data }) => decodeTxtPresentation(data, { allowUnquoted: true }))
    .filter((record): record is string => record !== null);
}

export function tagValues(record: string): Map<string, string> | null {
  const tags = new Map<string, string>();
  for (const component of record.split(';')) {
    const trimmed = component.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const separator = trimmed.indexOf('=');
    if (separator <= 0) {
      return null;
    }

    const name = trimmed.slice(0, separator).trim();
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name) || tags.has(name)) {
      return null;
    }
    tags.set(name, trimmed.slice(separator + 1).trim());
  }
  return tags;
}

function secureUrl(value: string, logo: boolean): URL | null {
  if (value === '') {
    return null;
  }
  if (value.includes(',')) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (
    url.protocol !== 'https:' ||
    !url.hostname.includes('.') ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return null;
  }
  if (logo && !/\.svgz?$/i.test(url.pathname)) {
    return null;
  }
  return url;
}
