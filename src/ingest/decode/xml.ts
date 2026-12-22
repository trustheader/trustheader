import { SaxesParser, type SaxesTagNS } from "saxes";

import { type ByteSource, decodeUtf8, toUint8Array } from "./bytes";
import { asDecodeError, DecodeError } from "./errors";
import {
  assertNoDoctypeOrEntity,
  MAX_XML_ATTRIBUTES_PER_ELEMENT,
  MAX_XML_DEPTH,
  MAX_XML_ELEMENTS,
  structureLimitExceeded,
} from "./hardening";

export interface XmlRootSummary {
  readonly name: string;
  readonly namespaceUri: string;
  readonly immediateChildren: ReadonlySet<string>;
}

/**
 * Parse only after the generic DTD/entity guard has completed. The structure ceilings throw from
 * the parser's own callbacks, so parsing stops at the first breach.
 */
export function parseXmlRoot(source: ByteSource): XmlRootSummary {
  const bytes = toUint8Array(source);
  assertNoDoctypeOrEntity(bytes);
  const immediateChildren = new Set<string>();
  const stack: string[] = [];
  let root: XmlRootSummary | undefined;
  let parserError: Error | undefined;
  const parser = new SaxesParser({ xmlns: true, position: true });
  let elements = 0;
  let attributes = 0;
  parser.on("opentagstart", () => {
    elements += 1;
    attributes = 0;
    if (elements > MAX_XML_ELEMENTS) {
      throw structureLimitExceeded("XML element count", MAX_XML_ELEMENTS);
    }
    if (stack.length >= MAX_XML_DEPTH) {
      throw structureLimitExceeded("XML nesting", MAX_XML_DEPTH);
    }
  });
  parser.on("attribute", () => {
    attributes += 1;
    if (attributes > MAX_XML_ATTRIBUTES_PER_ELEMENT) {
      throw structureLimitExceeded("XML attribute count", MAX_XML_ATTRIBUTES_PER_ELEMENT);
    }
  });
  parser.on("opentag", (tag: SaxesTagNS) => {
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
  parser.on("closetag", () => {
    stack.pop();
  });
  parser.on("error", (error) => {
    parserError ??= error;
  });
  try {
    parser.write(decodeUtf8(bytes)).close();
  } catch (error: unknown) {
    throw asDecodeError(error, "xml-malformed", "XML document is malformed");
  }
  if (parserError !== undefined) {
    throw new DecodeError(parserError.message, "xml-malformed", {
      cause: parserError,
    });
  }
  if (root === undefined || stack.length !== 0) {
    throw new DecodeError("XML document has no complete root", "xml-malformed");
  }
  return root;
}
