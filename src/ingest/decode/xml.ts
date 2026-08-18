import { SaxesParser, type SaxesTagNS } from 'saxes';

import { decodeUtf8, type ByteSource, toUint8Array } from './bytes';
import { asDecodeError, DecodeError } from './errors';
import { assertNoDoctypeOrEntity } from './hardening';

export interface XmlRootSummary {
  readonly name: string;
  readonly namespaceUri: string;
  readonly immediateChildren: ReadonlySet<string>;
}

/** Parse only after the generic DTD/entity guard has completed. */
export function parseXmlRoot(source: ByteSource): XmlRootSummary {
  const bytes = toUint8Array(source);
  assertNoDoctypeOrEntity(bytes);
  const immediateChildren = new Set<string>();
  const stack: string[] = [];
  let root: XmlRootSummary | undefined;
  let parserError: Error | undefined;
  const parser = new SaxesParser({ xmlns: true, position: true });
  parser.on('opentag', (tag: SaxesTagNS) => {
    if (stack.length === 0) {
      root = {
        name: tag.local,
        namespaceUri: tag.uri,
        immediateChildren,
      };
    } else if (stack.length === 1) {
      immediateChildren.add(tag.local);
    }
    stack.push(tag.local);
  });
  parser.on('closetag', () => {
    stack.pop();
  });
  parser.on('error', (error) => {
    parserError ??= error;
  });
  try {
    parser.write(decodeUtf8(bytes)).close();
  } catch (error: unknown) {
    throw asDecodeError(error, 'xml-malformed', 'XML document is malformed');
  }
  if (parserError !== undefined) {
    throw new DecodeError(parserError.message, 'xml-malformed', {
      cause: parserError,
    });
  }
  if (root === undefined || stack.length !== 0) {
    throw new DecodeError('XML document has no complete root', 'xml-malformed');
  }
  return root;
}
