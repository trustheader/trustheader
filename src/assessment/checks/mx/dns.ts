import type { AssessmentExecutionContext } from '../../context';
import type {
  DohJsonMessage,
  DohJsonRecord,
  RecordType,
} from '../../../shared/resolver';

export interface MxRecord {
  readonly preference: number;
  readonly host: string;
}

export async function jsonQuery(
  context: AssessmentExecutionContext,
  name: string,
  type: RecordType,
  dnssec = false,
): Promise<DohJsonMessage> {
  const response = await context.resolver.query(name, type, { dnssec });
  if (response.transport !== 'json') {
    throw new Error('Resolver did not return a JSON DoH response');
  }
  return response.message;
}

export function records(
  message: DohJsonMessage,
  type: number,
): readonly DohJsonRecord[] {
  return (message.Answer ?? []).filter((record) => record.type === type);
}

export function parseMxRecords(message: DohJsonMessage): readonly MxRecord[] {
  return records(message, 15)
    .map((record) => parseMxRecord(record.data))
    .filter((record): record is MxRecord => record !== null);
}

export function parseMxRecord(value: string): MxRecord | null {
  const match = /^(\d{1,5})\s+([^\s]+)\.?$/.exec(value.trim());
  if (match === null) {
    return null;
  }
  const preference = Number(match[1]);
  const target = match[2];
  if (
    !Number.isSafeInteger(preference) ||
    preference > 65535 ||
    target === undefined
  ) {
    return null;
  }
  return { preference, host: target.toLowerCase().replace(/\.$/, '') };
}

export function hasAddress(message: DohJsonMessage): boolean {
  return records(message, 1).length > 0 || records(message, 28).length > 0;
}

export function hasIpv6(message: DohJsonMessage): boolean {
  return records(message, 28).length > 0;
}

export function isIpLiteral(value: string): boolean {
  return (
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value) ||
    value.includes(':') ||
    (value.startsWith('[') && value.endsWith(']'))
  );
}
