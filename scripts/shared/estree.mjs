import { parseSync } from "oxc-parser";

export function parseAst(fileName, source) {
  return parseSync(fileName, source).program;
}

export function walkAst(node, visit, ancestors = []) {
  if (node === null || typeof node !== "object") return;
  if (typeof node.type === "string") {
    if (visit(node, ancestors) === false) return;
    ancestors.push(node);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== null && typeof item === "object" && typeof item.type === "string") {
          walkAst(item, visit, ancestors);
        }
      }
    } else if (value !== null && typeof value === "object" && typeof value.type === "string") {
      walkAst(value, visit, ancestors);
    }
  }
  if (typeof node.type === "string") {
    ancestors.pop();
  }
}

export function unwrapExpression(node) {
  let current = node;
  while (
    current !== null &&
    current !== undefined &&
    (current.type === "ParenthesizedExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSSatisfiesExpression")
  ) {
    current = current.expression;
  }
  return current;
}

export function stringLiteralValue(node) {
  if (node === null || node === undefined) return null;
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw ?? "";
  }
  return null;
}

export function propertyKeyName(key, computed = false) {
  if (computed || key === null || key === undefined) return undefined;
  if (key.type === "Identifier") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return undefined;
}
