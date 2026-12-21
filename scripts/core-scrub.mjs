// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { extname } from "node:path";

/** @param {string} value */
export const escapeRegExpLiteral = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** @typedef {"proto" | "javascript" | "rust" | "slash"} Syntax
 * @typedef {Readonly<{preserveComments?: boolean, preserveStrings?: boolean}>} ScrubOptions
 */

const JS_REGEX_PREFIX_KEYWORDS = new Set([
  "await", "case", "default", "delete", "in", "instanceof",
  "new", "return", "throw", "typeof", "void", "yield",
]);
const JS_CONTROL_HEADERS = new Set(["catch", "for", "if", "switch", "while", "with"]);
const JS_STATEMENT_PREFIXES = new Set([";", "do", "else", "finally", "try"]);
const JS_LINE_TERMINATOR = /[\n\r\u2028\u2029]/u;

/** @param {string} source @param {number} start */
function javascriptLineEnd(source, start) {
  let cursor = start;
  while (cursor < source.length && !JS_LINE_TERMINATOR.test(source.charAt(cursor))) cursor += 1;
  return cursor;
}

/** @typedef {"statement" | "expression" | "value" | "property" | "control"} JavaScriptGoal */

/** @param {string} value @param {JavaScriptGoal} previous @param {string | undefined} header
 * @returns {JavaScriptGoal} */
function javascriptTokenGoal(value, previous, header) {
  if (value === "." || value === "#") return "property";
  if (previous === "property") return "value";
  if (JS_CONTROL_HEADERS.has(value)) return "control";
  if (JS_STATEMENT_PREFIXES.has(value)) return "statement";
  if (value === "of" && header === "for") return "expression";
  // Postfix updates and TypeScript non-null assertions still end a value.
  if (value === "++" || value === "--" || value === "!") return previous === "value" ? "value" : "expression";
  if (value === "..." || JS_REGEX_PREFIX_KEYWORDS.has(value)) return "expression";
  return /^[=:\[,&|?+*/%~^<>-]$/u.test(value) ? "expression" : "value";
}

// Comments and whitespace leave the lexical goal unchanged. A control header
// can be followed by a statement starting with a regex, while a call or a
// parenthesized value can be followed by division. Track nesting iteratively.
function javascriptScanner() {
  // Consume the slash of a closing JSX tag with its opener. It must never
  // start a pattern that masks the expressions between two closing tags.
  const token = /[\p{ID_Continue}$\u200c\u200d]+|\+\+|--|\.\.\.|<\/(?=[\p{ID_Continue}$.:~-]*\s*>)|\s+|./uy;
  /** @type {string[]} */
  const parentheses = [];
  /** @type {boolean[]} */
  const blocks = [];
  /** @type {number[]} */
  const templateBraces = [];
  let unterminated = false;
  /** @type {JavaScriptGoal} */
  let goal = "statement";
  let header = "";
  let retryRegexAt = 0;

  /** @param {string} value */
  function advanceGoal(value) {
    if (value === "(") {
      parentheses.push(goal === "control" ? header : "");
      goal = "expression";
    } else if (value === ")") {
      goal = parentheses.pop() ? "statement" : "value";
    } else if (value === "{") {
      const block = goal === "statement" || goal === "control";
      blocks.push(block);
      goal = block ? "statement" : "expression";
    } else if (value === "}") {
      goal = blocks.pop() ? "statement" : "value";
    } else {
      if (goal === "control" && header === "for" && value === "await") return;
      goal = javascriptTokenGoal(value, goal, parentheses.at(-1));
      if (goal === "control") header = value;
    }
  }

  /** @param {string} source @param {number} start */
  function advance(source, start) {
    token.lastIndex = start;
    const value = token.exec(source)?.[0];
    if (!value) return start + 1;
    if (!/^\s/u.test(value)) advanceGoal(value);
    return token.lastIndex;
  }

  /** @param {string} source @param {number} start */
  function literal(source, start) {
    const template = advanceTemplate(source, start, templateBraces);
    if (template) {
      unterminated = template.unterminated === true;
      goal = template.opensExpr ? "expression" : "value";
      return template.end;
    }
    const first = source.charAt(start);
    const regex = first === "/" && start >= retryRegexAt && (goal === "expression" || goal === "statement");
    if (!regex && first !== "'" && first !== '"') return start;
    let end = quotedEnd(source, start);
    if (end === start) {
      // An unterminated pattern has already scanned the rest of this line.
      // Keep those tokens visible without rescanning every nested slash.
      retryRegexAt = javascriptLineEnd(source, start);
      return start;
    }
    if (regex) {
      while (/[dgimsuvy]/u.test(source.charAt(end))) end += 1;
    }
    goal = "value";
    return end;
  }
  return { advance, literal, depth: () => templateBraces.length, unterminated: () => unterminated };
}

/** @param {string} source @param {number} start @param {boolean} nested */
function blockCommentEnd(source, start, nested) {
  let depth = 1;
  let cursor = start + 2;
  while (cursor < source.length) {
    if (source.startsWith("*/", cursor)) {
      cursor += 2;
      if (--depth === 0) return cursor;
    } else if (nested && source.startsWith("/*", cursor)) {
      cursor += 2;
      depth += 1;
    } else {
      cursor += 1;
    }
  }
  return source.length;
}

/** @param {string} source @param {number} start @param {string} delimiter */
function delimitedEnd(source, start, delimiter) {
  const closing = source.indexOf(delimiter, start);
  return closing < 0 ? source.length : closing + delimiter.length;
}

/** @param {string} source @param {number} start */
function quotedEnd(source, start) {
  const delimiter = source.charAt(start);
  let characterClass = false;
  for (let cursor = start + 1; cursor < source.length; cursor += 1) {
    const current = source.charAt(cursor);
    if (delimiter === "/" && JS_LINE_TERMINATOR.test(current)) return start;
    if (current === "\\") {
      if (delimiter === "/" && JS_LINE_TERMINATOR.test(source.charAt(cursor + 1))) return start;
      cursor += 1;
      continue;
    }
    if (delimiter === "/") {
      if (current === "[") characterClass = true;
      if (current === "]") characterClass = false;
    }
    if (!characterClass && current === delimiter) return cursor + 1;
  }
  return delimiter === "/" ? start : source.length;
}

/** @param {string} source @param {number} start */
function templateChunkEnd(source, start) {
  for (let cursor = start; cursor < source.length; cursor += 1) {
    const current = source.charAt(cursor);
    if (current === "\\") {
      cursor += 1;
      continue;
    }
    if (current === "`") return { end: cursor + 1, opensExpr: false };
    if (current === "$" && source.charAt(cursor + 1) === "{") return { end: cursor + 2, opensExpr: true };
  }
  return { end: source.length, opensExpr: false, unterminated: true };
}

/** @param {string} source @param {number} cursor @param {number[]} templateBraces */
function advanceTemplate(source, cursor, templateBraces) {
  const current = source.charAt(cursor);
  const top = templateBraces.length - 1;
  if (top >= 0 && current === "{") {
    templateBraces[top] = (templateBraces[top] ?? 0) + 1;
    return null;
  }
  if (top >= 0 && current === "}" && (templateBraces[top] ?? 0) > 0) {
    templateBraces[top] = (templateBraces[top] ?? 0) - 1;
    return null;
  }
  if (current !== "`" && !(top >= 0 && current === "}")) return null;
  if (current === "}") templateBraces.pop();
  const chunk = templateChunkEnd(source, cursor + 1);
  if (chunk.opensExpr) templateBraces.push(0);
  return chunk;
}

// Retain the entire template for consumers that check interpolated text.
// A backtick inside a substitution starts a nested template. Braces in a
// quoted string, comment or regular expression cannot end the substitution.
/** @param {string} source @param {number} start @param {number} limit */
export function javascriptTemplateEnd(source, start, limit) {
  const scanner = javascriptScanner();
  let cursor = scanner.literal(source, start);
  while (cursor < source.length && scanner.depth()) {
    if (scanner.depth() > limit) return "template nesting limit exceeded";
    const comment = commentEnd(source, cursor, "javascript");
    if (comment !== cursor) {
      cursor = comment;
      continue;
    }
    if (source.startsWith("\\u", cursor)) return "escaped identifier prevents source verification";
    const end = scanner.literal(source, cursor);
    cursor = end === cursor ? scanner.advance(source, cursor) : end;
  }
  return scanner.depth() || scanner.unterminated() ? "unterminated literal" : cursor;
}

/** @param {string} source @param {number} start */
function rustLiteralEnd(source, start) {
  const first = source.charAt(start);
  if (first === "'") {
    // A character containing a double quote must not hide the rest of
    // the file. A lifetime or label has no closing delimiter.
    const character = /^'(?:[^'\\\n\r]|\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]{1,12}\}|.))'/u
      .exec(source.slice(start, start + 18));
    return character ? start + character[0].length : start;
  }
  let prefix = start;
  if (first === "b" || first === "c") prefix += 1;
  if (source.charAt(prefix) !== "r") return start;
  let cursor = prefix + 1;
  while (source.charAt(cursor) === "#") cursor += 1;
  if (source.charAt(cursor) !== '"') return start;
  const hashes = source.slice(prefix + 1, cursor);
  return delimitedEnd(source, cursor + 1, '"' + hashes);
}

/** @param {string} source @param {number} start @param {Syntax} syntax */
function literalEnd(source, start, syntax) {
  const first = source.charAt(start);
  if (syntax === "slash" && source.startsWith('"""', start)) {
    return delimitedEnd(source, start + 3, '"""');
  }
  if (first === '"') return quotedEnd(source, start);
  if (syntax === "rust") return rustLiteralEnd(source, start);
  if (first === "'") return quotedEnd(source, start);
  return start;
}

/** @param {string} source @param {number} start @param {Syntax} syntax */
function commentEnd(source, start, syntax) {
  if (source.startsWith("//", start)) {
    if (syntax === "javascript") return javascriptLineEnd(source, start + 2);
    const lineEnd = source.indexOf("\n", start + 2);
    return lineEnd < 0 ? source.length : lineEnd;
  }
  if (source.startsWith("/*", start)) {
    return blockCommentEnd(source, start, syntax === "rust" || syntax === "slash");
  }
  return start;
}

// The source checker indexes UTF-16 offsets. Replace each code unit rather
// than each Unicode scalar so symbols following non-BMP text stay aligned.
/** @param {string} source */
function mask(source) {
  return source.replace(/[^\n]/g, " ");
}

/** @param {string} source @param {Syntax} syntax @param {ScrubOptions} [options] */
function scrub(source, syntax, options = {}) {
  let output = "";
  let retained = 0;
  let cursor = 0;
  const javascript = syntax === "javascript" ? javascriptScanner() : null;
  while (cursor < source.length) {
    const end = commentEnd(source, cursor, syntax);
    const comment = end > cursor;
    const next = comment ? end : javascript?.literal(source, cursor) ?? literalEnd(source, cursor, syntax);
    if (next === cursor) {
      cursor = javascript?.advance(source, cursor) ?? cursor + 1;
      continue;
    }
    if (!(comment ? options.preserveComments : options.preserveStrings)) {
      output += source.slice(retained, cursor) + mask(source.slice(cursor, next));
      retained = next;
    }
    cursor = next;
  }
  return output + source.slice(retained);
}

/** @param {string} source */
export const scrubProtoCommentsAndStrings = source => scrub(source, "proto");

/** @param {string} source @param {ScrubOptions} [options] */
export const scrubJavaScriptCommentsAndStrings = (source, options) => scrub(source, "javascript", options);

const MAX_RUST_ITEM_DEPTH = 256;

// Evidence for an owner or destructor must be present in the same build as
// the protected value. Only ordinary module scopes may enclose the item.
// Delimiters in comments and literals have already been masked at this point.
/** @param {string} scrubbed @param {number} offset */
export function unconditionalRustItem(scrubbed, offset) {
  const prefix = scrubbed.slice(0, offset);
  if (/#\s*!\s*\[\s*cfg(?:_attr)?\b/u.test(prefix)) return false;
  const conditional = /#\s*\[\s*(?:r#)?cfg(?:_attr)?\b/u;
  /** @type {Array<{start: number, end: number, close: string}>} */
  const parents = [];
  let start = 0;
  for (const token of prefix.matchAll(/[;()[\]{}]/gu)) {
    const value = token[0];
    if (value === ";") {
      start = token.index + 1;
    } else if (value === "{" || value === "(" || value === "[") {
      if (parents.length >= MAX_RUST_ITEM_DEPTH) return false;
      parents.push({ start, end: token.index, close: value === "{" ? "}" : value === "(" ? ")" : "]" });
      start = token.index + 1;
    } else {
      const parent = parents.pop();
      if (parent?.close !== value) return false;
      start = value === "}" ? token.index + 1 : parent.start;
    }
  }
  for (const parent of parents) {
    const head = prefix.slice(parent.start, parent.end);
    if (parent.close !== "}" || conditional.test(head) || !/\bmod\s+(?:r#)?\w+\s*$/u.test(head)) return false;
  }
  return !conditional.test(prefix.slice(start));
}

/** @param {string} source */
export const scrubRustCommentsAndStrings = source => scrub(source, "rust");

/** @param {string} source @param {Readonly<{preserveComments?: boolean}>} [options] */
export const scrubSlashCommentsAndStrings = (source, options) => scrub(source, "slash", options);

/** @param {string} source */
export const scrubSlashCommentsPreservingStrings = source => scrub(source, "slash", { preserveStrings: true });

/** @param {string} source */
export const scrubHashCommentsPreservingStrings = (source) =>
  source
    .split("\n")
    .map((line) => {
      let quote = null;
      for (let index = 0; index < line.length; index += 1) {
        const character = line.charAt(index);
        if (quote !== null) {
          if (character === "\\") {
            index += 1;
          } else if (character === quote) {
            quote = null;
          }
          continue;
        }
        if (character === '"' || character === "'") {
          quote = character;
        } else if (character === "#" && (index === 0 || /\s/u.test(line.charAt(index - 1)))) {
          return line.slice(0, index);
        }
      }
      return line;
    })
    .join("\n");

/** @param {string} source */
export const scrubHtmlComments = source => source.replace(/<!--[\s\S]*?-->/gu, mask);

/** @param {string} path @param {string} source */
export const scrubCommentsForAssertion = (path, source) => {
  const extension = extname(path).toLowerCase();
  if ([".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"].includes(extension)) {
    return scrubJavaScriptCommentsAndStrings(source, { preserveStrings: true });
  }
  if (
    [".c", ".cc", ".cpp", ".h", ".hpp", ".java", ".kt", ".kts", ".proto", ".rs", ".swift"]
      .includes(extension)
  ) {
    if (extension === ".rs") return scrub(source, "rust", { preserveStrings: true });
    if (extension === ".proto") return scrub(source, "proto", { preserveStrings: true });
    return scrubSlashCommentsPreservingStrings(source);
  }
  if ([".py", ".rb", ".sh", ".toml", ".yaml", ".yml"].includes(extension) || path.endsWith("/.gitignore")) {
    return scrubHashCommentsPreservingStrings(source);
  }
  if (extension === ".md") {
    return scrubHtmlComments(source);
  }
  return source;
};
