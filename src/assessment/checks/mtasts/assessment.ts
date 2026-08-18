import { defaultFetch } from '../../../shared/fetcher';
import { narrowAssessmentContext } from '../../context';
import { defineCheck } from '../../registry';
import type { Finding } from '../../../shared/types';

import { lookupTxt } from '../dmarc/dns';
import { jsonQuery, parseMxRecords } from '../mx/dns';

const CHECK_ID = 'tls-mta-sts';
const POLICY_PATH = '/.well-known/mta-sts.txt';
const ONE_WEEK_SECONDS = 604_800;
const MAX_POLICY_AGE_SECONDS = 31_557_600;
const POLICY_FETCH_TIMEOUT_MS = 10_000;
const MAX_POLICY_BODY_BYTES = 65_536;

interface Policy {
  readonly mode: 'enforce' | 'testing' | 'none';
  readonly mxPatterns: readonly string[];
  readonly maxAge: number;
}

export default defineCheck(
  {
    id: CHECK_ID,
    category: 'tls',
    severity: 'critical',
    title: 'MTA-STS record and policy',
    rationale:
      'MTA-STS protects SMTP delivery only when its discovery record, HTTPS policy, and MX constraints agree.',
    remediation:
      'Publish one valid MTA-STS TXT record and a matching HTTPS policy in enforce mode.',
    async run(value) {
      const context = narrowAssessmentContext(value);
      const discovery = await lookupTxt(
        context.resolver,
        `_mta-sts.${context.domain}`,
      );
      const records = discovery.records.filter((candidate) =>
        candidate.startsWith('v=STSv1;'),
      );
      if (records.length === 0) {
        return finding('info', null, 'No MTA-STS discovery record was found.');
      }
      if (records.length !== 1) {
        return finding(
          'fail',
          `${String(records.length)} MTA-STS discovery records`,
          'MTA-STS requires exactly one usable discovery record.',
        );
      }
      const record = records[0] ?? '';
      const policyId = parseDiscoveryRecord(record);
      if (policyId === null) {
        return finding(
          'fail',
          record,
          'The MTA-STS discovery record has invalid syntax.',
        );
      }

      const policyUrl = `https://mta-sts.${context.domain}${POLICY_PATH}`;
      let response: Response;
      try {
        response = await (context.fetcher ?? defaultFetch)(policyUrl, {
          redirect: 'manual',
          signal: AbortSignal.timeout(POLICY_FETCH_TIMEOUT_MS),
        });
      } catch {
        return finding(
          'fail',
          'HTTPS policy fetch rejected',
          `The runtime rejected HTTPS to mta-sts.${context.domain}; the policy-host certificate hostname, chain, expiry, or endpoint reachability failed, and the Fetch API does not expose which condition caused the rejection.`,
        );
      }
      if (response.status >= 300 && response.status < 400) {
        return finding(
          'fail',
          `HTTP ${String(response.status)}`,
          'Critical: the MTA-STS policy path redirects, and senders are forbidden from following redirects.',
        );
      }
      if (response.status !== 200) {
        return finding(
          'fail',
          `HTTP ${String(response.status)}`,
          'The discovery TXT record is present but the HTTPS policy is missing or unavailable, leaving a half-configured deployment with no protection for senders without a cached policy.',
        );
      }
      const contentType = response.headers.get('content-type');
      if (!isPlainText(contentType)) {
        return finding(
          'fail',
          contentType,
          'The policy response must use text/plain with no charset other than UTF-8 or US-ASCII.',
        );
      }
      const policyHostEvidence = `The runtime accepted the HTTPS certificate for mta-sts.${context.domain}.`;
      let policyBody: string | null;
      try {
        policyBody = await readBoundedUtf8(response, MAX_POLICY_BODY_BYTES);
      } catch {
        return finding(
          'fail',
          'Unreadable policy body',
          `The MTA-STS policy body could not be read as UTF-8 text. ${policyHostEvidence}`,
        );
      }
      if (policyBody === null) {
        return finding(
          'fail',
          'Oversized policy body',
          `The MTA-STS policy body exceeds the 65536-byte safety limit. ${policyHostEvidence}`,
        );
      }
      const policy = parsePolicy(policyBody);
      if (policy === null) {
        return finding(
          'fail',
          'Invalid policy body',
          `The MTA-STS policy has invalid syntax or is missing a required field. ${policyHostEvidence}`,
        );
      }
      if (policy.maxAge > MAX_POLICY_AGE_SECONDS) {
        return finding(
          'fail',
          `mode=${policy.mode}; max_age=${String(policy.maxAge)}; policy id=${policyId}`,
          `RFC 8461 limits max_age to 31557600 seconds. ${policyHostEvidence}`,
        );
      }
      const mxResponse = await jsonQuery(context, context.domain, 'MX');
      if (mxResponse.Status !== 0) {
        return finding(
          'error',
          `MX DNS response ${String(mxResponse.Status)}`,
          'The published MX set could not be retrieved, so policy divergence is not assessable.',
        );
      }
      const actualMx = parseMxRecords(mxResponse).map(({ host }) => host);
      const uncoveredMx =
        policy.mode === 'none'
          ? []
          : actualMx.filter(
              (host) =>
                !policy.mxPatterns.some((pattern) => matchesMx(pattern, host)),
            );
      const unusedPatterns =
        policy.mode === 'none'
          ? []
          : policy.mxPatterns.filter(
              (pattern) => !actualMx.some((host) => matchesMx(pattern, host)),
            );
      if (uncoveredMx.length > 0 || unusedPatterns.length > 0) {
        return finding(
          'fail',
          `mode=${policy.mode}; max_age=${String(policy.maxAge)}`,
          [
            uncoveredMx.length === 0
              ? null
              : `Published MX hosts not covered by the policy: ${uncoveredMx.join(', ')}.`,
            unusedPatterns.length === 0
              ? null
              : `Policy patterns with no corresponding published MX host: ${unusedPatterns.join(', ')}.`,
          ]
            .filter((issue): issue is string => issue !== null)
            .concat(policyHostEvidence)
            .join(' '),
        );
      }
      if (policy.mode === 'none') {
        return finding(
          'info',
          `mode=none; max_age=${String(policy.maxAge)}; policy id=${policyId}`,
          `None mode provides no active MTA-STS protection and is appropriate only as the deliberate removal transition before withdrawing the TXT record and policy endpoint. ${policyHostEvidence}`,
        );
      }
      const warnings: string[] = [];
      if (policy.mode === 'testing') {
        warnings.push(
          'Testing mode permits delivery after validation failures and therefore provides no delivery protection if left in place.',
        );
      }
      if (policy.maxAge < ONE_WEEK_SECONDS) {
        warnings.push(
          'The max_age is shorter than one week; RFC 8461 expects production policy lifetimes to be in the range of weeks or greater.',
        );
      }
      if (warnings.length > 0) {
        return finding(
          'warn',
          `mode=${policy.mode}; max_age=${String(policy.maxAge)}; policy id=${policyId}`,
          `${warnings.join(' ')} ${policyHostEvidence}`,
        );
      }

      return finding(
        'pass',
        `mode=${policy.mode}; max_age=${String(policy.maxAge)}; policy id=${policyId}`,
        `The TXT record, HTTPS policy, and published MX hosts are consistent. ${policyHostEvidence}`,
      );
    },
  },
  ['mx-hygiene'],
);

function parseDiscoveryRecord(record: string): string | null {
  const fields = record.split(';');
  if (fields[0] !== 'v=STSv1') return null;
  let policyId: string | null = null;
  for (let index = 1; index < fields.length; index += 1) {
    const field = fields[index]?.trim() ?? '';
    if (field === '' && index === fields.length - 1) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}=[^=;\s]+$/.test(field)) {
      return null;
    }
    if (field.startsWith('id=') && policyId === null) {
      const value = field.slice(3);
      if (!/^[A-Za-z0-9]{1,32}$/.test(value)) return null;
      policyId = value;
    }
  }
  return policyId;
}

function isPlainText(contentType: string | null): boolean {
  if (contentType === null) return false;
  const [mediaType, ...parameters] = contentType
    .split(';')
    .map((part) => part.trim().toLowerCase());
  if (mediaType !== 'text/plain') return false;
  const charset = parameters
    .map((parameter) => /^charset\s*=\s*"?([^"\s]+)"?$/.exec(parameter)?.[1])
    .find((value) => value !== undefined);
  return charset === undefined || charset === 'utf-8' || charset === 'us-ascii';
}

async function readBoundedUtf8(
  response: Response,
  maxBytes: number,
): Promise<string | null> {
  const declaredLength = response.headers.get('content-length');
  if (
    declaredLength !== null &&
    /^\d+$/.test(declaredLength) &&
    Number(declaredLength) > maxBytes
  ) {
    return null;
  }
  const responseBody = response.body as ReadableStream<Uint8Array> | null;
  if (responseBody === null) return '';

  const reader = responseBody.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let finished = false;
  try {
    while (!finished) {
      const result = await reader.read();
      if (result.done) {
        finished = true;
        continue;
      }
      const chunk = result.value;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
    body,
  );
}

function parsePolicy(body: string): Policy | null {
  if (/\r(?!\n)/.test(body)) return null;
  const lines = body.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const fields: [string, string][] = [];
  for (const line of lines) {
    const separator = line.indexOf(':');
    if (separator <= 0) return null;
    const name = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(name) ||
      value === '' ||
      hasControlCharacter(value)
    ) {
      return null;
    }
    fields.push([name, value]);
  }
  const first = (name: string) => fields.find(([field]) => field === name)?.[1];
  if (first('version') !== 'STSv1') return null;
  const mode = first('mode');
  if (mode !== 'enforce' && mode !== 'testing' && mode !== 'none') {
    return null;
  }
  const maxAgeText = first('max_age');
  if (maxAgeText === undefined || !/^\d{1,10}$/.test(maxAgeText)) return null;
  const maxAge = Number(maxAgeText);
  if (!Number.isSafeInteger(maxAge) || maxAge < 0) return null;
  const mxPatterns = fields
    .filter(([field]) => field === 'mx')
    .map(([, pattern]) => normalizeMxPattern(pattern));
  if (mxPatterns.some((pattern) => pattern === null)) return null;
  const validMxPatterns = mxPatterns.filter(
    (pattern): pattern is string => pattern !== null,
  );
  if (mode !== 'none' && validMxPatterns.length === 0) return null;
  return {
    mode,
    mxPatterns: validMxPatterns,
    maxAge,
  };
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit < 32 || codeUnit === 127) return true;
  }
  return false;
}

function normalizeMxPattern(value: string): string | null {
  const normalized = value.toLowerCase().replace(/\.$/, '');
  const domain = normalized.startsWith('*.') ? normalized.slice(2) : normalized;
  if (domain === '' || domain.length > 253) return null;
  const labels = domain.split('.');
  if (
    labels.some(
      (label) =>
        label.length === 0 ||
        label.length > 63 ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    )
  ) {
    return null;
  }
  return normalized.startsWith('*.') ? `*.${domain}` : domain;
}

function matchesMx(pattern: string, host: string): boolean {
  if (!pattern.startsWith('*.')) return host === pattern;
  const suffix = pattern.slice(2);
  return (
    host.endsWith(`.${suffix}`) &&
    host.split('.').length === suffix.split('.').length + 1
  );
}

function finding(
  status: Finding['status'],
  observed: string | null,
  detail: string,
): Finding {
  return {
    checkId: CHECK_ID,
    status,
    observed,
    expected:
      'One valid discovery record and an enforce policy covering every MX host',
    detail,
  };
}
