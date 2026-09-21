import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const LOGGED_STEP_FIELDS = new Set(["env", "run", "with"]);
const PROTECTED_CONFIG_NAME = /(?:^|_)PROTECTED_CONFIG(?:_|$)/iu;
const VARIABLE_REFERENCE =
  /\bvars\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*)|\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\])/giu;

function withoutComment(line) {
  let quote;
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (quote === "'") {
      if (character !== quote) continue;
      if (line[index + 1] === quote) index += 1;
      else quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") quote = character;
    else if (character === "#") return line.slice(0, index);
  }
  return line;
}

function indentation(line) {
  return /^ */u.exec(line)?.[0].length ?? 0;
}

function protectedConfigReferences(line) {
  const names = [];
  for (const match of line.matchAll(VARIABLE_REFERENCE)) {
    const name = match[1] ?? match[2];
    if (PROTECTED_CONFIG_NAME.test(name)) names.push(name);
  }
  return names;
}

export function validateProtectedConfigWorkflowSource(relativePath, source) {
  const failures = [];
  const lines = source.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = withoutComment(lines[index]);
    const field = /^( *)(-\s+)?(env|run|with)\s*:\s*(.*)$/u.exec(line);
    if (field === null || !LOGGED_STEP_FIELDS.has(field[3])) continue;

    const fieldIndentation = field[1].length + (field[2] === undefined ? 0 : 2);
    const fieldLines = [{ line: field[4], lineNumber: index + 1 }];
    for (let nested = index + 1; nested < lines.length; nested += 1) {
      const nestedLine = withoutComment(lines[nested]);
      if (nestedLine.trim() !== "" && indentation(nestedLine) <= fieldIndentation) break;
      fieldLines.push({ line: nestedLine, lineNumber: nested + 1 });
    }

    for (const candidate of fieldLines) {
      for (const name of protectedConfigReferences(candidate.line)) {
        failures.push(
          `Protected configuration logging policy (${relativePath}:${candidate.lineNumber}): vars.${name} must not be used in step ${field[3]}; use a masked secret.`,
        );
      }
    }
  }
  return failures;
}

async function workflowFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await workflowFiles(candidate)));
    else if (entry.isFile() && /\.ya?ml$/u.test(entry.name)) files.push(candidate);
  }
  return files;
}

export async function validateProtectedConfigLogging(repositoryRoot) {
  const workflowRoot = path.join(repositoryRoot, ".github/workflows");
  const failures = [];
  for (const workflowPath of await workflowFiles(workflowRoot)) {
    failures.push(
      ...validateProtectedConfigWorkflowSource(
        path.relative(repositoryRoot, workflowPath),
        await readFile(workflowPath, "utf8"),
      ),
    );
  }
  return failures;
}
