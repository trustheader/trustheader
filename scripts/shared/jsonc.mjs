/**
 * Parse the JSONC subset used by Wrangler configuration files without corrupting
 * comment-like or comma-like sequences inside string literals.
 */
export function parseJsonc(text, label = "JSONC") {
  let stripped = "";
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    const next = text[index + 1];

    if (inString) {
      stripped += character;
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }

    if (character === '"') {
      inString = true;
      stripped += character;
      continue;
    }

    if (character === "/" && next === "/") {
      index += 1;
      while (index + 1 < text.length && text[index + 1] !== "\n" && text[index + 1] !== "\r") {
        index += 1;
      }
      continue;
    }

    if (character === "/" && next === "*") {
      const closing = text.indexOf("*/", index + 2);
      if (closing === -1) {
        throw new Error(`${label} contains an unterminated block comment`);
      }
      index = closing + 1;
      continue;
    }

    if (character === ",") {
      let lookahead = index + 1;
      while (lookahead < text.length) {
        const ahead = text[lookahead];
        const aheadNext = text[lookahead + 1];
        if (/\s/u.test(ahead)) {
          lookahead += 1;
          continue;
        }
        if (ahead === "/" && aheadNext === "/") {
          lookahead += 2;
          while (lookahead < text.length && text[lookahead] !== "\n" && text[lookahead] !== "\r") {
            lookahead += 1;
          }
          continue;
        }
        if (ahead === "/" && aheadNext === "*") {
          const closing = text.indexOf("*/", lookahead + 2);
          if (closing === -1) {
            throw new Error(`${label} contains an unterminated block comment`);
          }
          lookahead = closing + 2;
          continue;
        }
        break;
      }
      if (text[lookahead] === "}" || text[lookahead] === "]") {
        continue;
      }
    }

    stripped += character;
  }

  return JSON.parse(stripped);
}
